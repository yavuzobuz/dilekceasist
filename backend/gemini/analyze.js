import { applyCors, getSafeErrorMessage } from '../../lib/api/cors.js';
import { GEMINI_ANALYZE_FALLBACK_MODEL_NAME, GEMINI_ANALYZE_MODEL_NAME, getGeminiClient } from './_shared.js';
import {
    cleanupTemporaryUploadRefs,
    decryptTemporaryFilesToInlineDataParts,
    normalizeTemporaryEncryptedFileRefs,
} from '../storage/temp-uploads.js';
import { getAuthenticatedUserFromRequest } from '../../lib/api/generationQuota.js';

const MODEL_NAME = GEMINI_ANALYZE_MODEL_NAME;
const DEFAULT_ANALYZE_GLOBAL_TIMEOUT_MS = 55_000;
const ANALYZE_STREAM_HEARTBEAT_MS = 15_000;
const ANALYZE_TIMEOUT_MESSAGE = 'Belge analizi zaman asimina ugradi. Lutfen daha kisa bir belgeyle tekrar deneyin.';

const resolveRuntimeTimeoutCeilingMs = () => {
    if (process.env.VERCEL || process.env.NOW_REGION) return 59_000;
    return 600_000;
};

export const resolveAnalyzeGlobalTimeoutMs = () => {
    const configured = Number(process.env.ANALYZE_GLOBAL_TIMEOUT_MS || 0);
    const maxTimeoutMs = resolveRuntimeTimeoutCeilingMs();
    if (Number.isFinite(configured) && configured > 0) {
        return Math.max(5_000, Math.min(maxTimeoutMs, configured));
    }
    return DEFAULT_ANALYZE_GLOBAL_TIMEOUT_MS;
};

const createAnalyzeTimeoutError = (timeoutMs) => {
    const error = new Error(`analyze_timeout_${timeoutMs}ms`);
    error.status = 504;
    error.code = 'ANALYZE_TIMEOUT';
    return error;
};

const isAnalyzeTimeoutError = (error) => error?.code === 'ANALYZE_TIMEOUT';

const withAnalyzeTimeout = async (promiseFactory, timeoutMs = resolveAnalyzeGlobalTimeoutMs()) => {
    let timer;
    try {
        return await Promise.race([
            promiseFactory(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(createAnalyzeTimeoutError(timeoutMs)), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

const sanitizeTempUserId = (value) =>
    String(value || '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 80);

const getCleanupRefsForUser = (refs, userId) => {
    const expectedPrefix = `tmp/${sanitizeTempUserId(userId)}/`;
    return (Array.isArray(refs) ? refs : []).filter((ref) =>
        String(ref?.objectPath || '').startsWith(expectedPrefix)
    );
};

const ANALYZE_SYSTEM_INSTRUCTION = `Sen bir Turk hukuki asistansin. Gorevin yuklenen belgeleri analiz etmek.

TUM METIN BLOKLARINI birlestir ve analizi asagidaki JSON formatinda dondur:

{
  "summary": "Belgenin ozeti - kullaniciya gosterilecek anlatim",
  "potentialParties": ["Taraf1", "Taraf2"],
  "analysisInsights": {
    "documentType": "iddianame | mahkeme karari | sozlesme | ihtarname | tapu kaydi | bilirkisi raporu vb.",
    "caseStage": "dava oncesi | ilk derece | istinaf | temyiz | icra | idari basvuru vb.",
    "primaryDomain": "ceza | is_hukuku | aile | icra | borclar | ticaret | gayrimenkul | idare | vergi | tuketici | sigorta | miras | anayasa",
    "secondaryDomains": ["ikincil alan 1", "ikincil alan 2"],
    "caseType": "Kisa dava tipi veya uyusmazlik basligi",
    "coreIssue": "Dosyanin kalbindeki asil hukuki mesele",
    "keyFacts": ["Olay ozeti madde 1", "Olay ozeti madde 2"],
    "timeline": ["Tarih ve olay 1", "Tarih ve olay 2"],
    "claims": ["Iddia 1", "Iddia 2"],
    "defenses": ["Savunma 1", "Savunma 2"],
    "evidenceSummary": ["Delil 1", "Delil 2"],
    "legalIssues": ["Hukuki mesele 1", "Hukuki mesele 2"],
    "risksAndWeakPoints": ["Zayif nokta 1", "Eksik bilgi 1"],
    "missingCriticalInfo": ["Dilekce icin eksik bilgi 1"],
    "suggestedNextSteps": ["Sonraki adim 1", "Sonraki adim 2"],
    "webSearchPlan": {
      "coreQueries": ["Web icin ana sorgu 1", "Web icin ana sorgu 2"],
      "supportQueries": ["Destek sorgu 1"],
      "negativeQueries": ["Haric tutulacak konu 1"],
      "focusTopics": ["Odak konu 1", "Odak konu 2"]
    },
    "precedentSearchPlan": {
      "requiredConcepts": ["Zorunlu kavram 1", "Zorunlu kavram 2"],
      "supportConcepts": ["Destek kavram 1", "Destek kavram 2"],
      "evidenceConcepts": ["Delil kavrami 1", "Delil kavrami 2"],
      "negativeConcepts": ["Karistirilmamasi gereken kavram 1"],
      "preferredSource": "yargitay | danistay | bam | auto",
      "preferredBirimCodes": [],
      "searchSeedText": "Karar aramasina gidecek kisa ama anlamli metin",
      "searchVariants": [
        { "query": "+\"zorunlu ifade 1\" +\"zorunlu ifade 2\"", "mode": "strict" },
        { "query": "+\"zorunlu ifade 1\" +\"destek ifade\"", "mode": "broad" },
        { "query": "\"dava tipi\" \"kanun no veya madde\"", "mode": "statute" }
      ],
      "fallbackToNext": true,
      "queryMode": "short_issue | long_fact | document_style"
    }
  },
  "legalSearchPacket": {
    "primaryDomain": "ceza | is_hukuku | aile | icra | borclar | ticaret | gayrimenkul | idare | vergi | tuketici | sigorta | miras | anayasa",
    "caseType": "Kisa dava tipi veya uyusmazlik basligi",
    "coreIssue": "Aranacak asil hukuki mesele",
    "requiredConcepts": ["Zorunlu kavram 1", "Zorunlu kavram 2"],
    "supportConcepts": ["Destek kavram 1", "Destek kavram 2"],
    "evidenceConcepts": ["Delil kavrami 1", "Delil kavrami 2"],
    "negativeConcepts": ["Karistirilmamasi gereken kavram 1"],
    "preferredSource": "yargitay | danistay | bam | auto",
    "preferredBirimCodes": [],
    "searchSeedText": "Karar aramasina gidecek kisa ama anlamli metin",
    "searchVariants": [
      { "query": "+\"zorunlu ifade 1\" +\"zorunlu ifade 2\"", "mode": "strict" },
      { "query": "+\"zorunlu ifade 1\" +\"destek ifade\"", "mode": "broad" },
      { "query": "\"dava tipi\" \"kanun no veya madde\"", "mode": "statute" }
    ],
    "fallbackToNext": true,
    "queryMode": "short_issue | long_fact | document_style"
  },
  "caseDetails": {
    "caseTitle": "Dava basligi veya konu",
    "court": "Mahkeme adi",
    "fileNumber": "Dosya numarasi",
    "decisionNumber": "Karar numarasi",
    "decisionDate": "Karar tarihi"
  },
  "lawyerInfo": {
    "name": "Avukat adi",
    "bar": "Baro",
    "barNumber": "Sicil no",
    "address": "Adres",
    "phone": "Telefon",
    "email": "Email",
    "tcNo": "TC Kimlik No"
  },
  "contactInfo": [
    { "name": "Ad", "address": "Adres", "phone": "Telefon", "email": "Email", "tcNo": "TC" }
  ]
}

Kurallar:
- SADECE JSON dondur, baska aciklama ekleme.
- summary kullaniciya gosterilecek aciklamadir.
- analysisInsights detayli hukuk analizidir; bos birakma.
- legalSearchPacket emsal karar aramasi icin zorunludur; bos birakma.
- analysisInsights ile legalSearchPacket ayni dosya cizgisinde olmali; birbiriyle celismemeli.
- keyFacts, claims, defenses, evidenceSummary ve legalIssues olabildigince somut olsun.
- risksAndWeakPoints bolumune delil zafiyeti, celiski, sure, gorev, ispat veya eksik evrak gibi zayif noktalari yaz.
- missingCriticalInfo bolumune dilekceyi guclendirmek icin gereken ama belgede bulunmayan kritik verileri yaz.
- webSearchPlan internette aranabilecek net ve dogrulanabilir sorgular uretsin.
- precedentSearchPlan karar aramasinda ise yarayacak cekirdek kavramlari cikarsin.
- requiredConcepts genel degil, karar aramada ise yarayan cekirdek hukuki kavramlar olsun.
- Taraf yonunu mutlaka oku: belge sanik/supheli/mudafii/davali savunmasi ise legalSearchPacket ve searchVariants lehe/defansif emsal aramali; sadece aleyhe olgu benzerligi uretme.
- Ceza savunmasinda searchVariants icinde en az bir lehe varyant olsun: beraat, bozma, supheden sanik yararlanir, somut delil, delil yetersizligi, hukuka aykiri delil, vasif degisikligi veya TCK 188-TCK 191 ayrimi gibi kavramlari olaya gore kullan.
- Uyusturucu ticareti iddiasinda paketleme, hassas terazi, kullanici tanik, ayni paketleme materyali gibi olgulari tek basina query yapma; bunlari kisisel kullanim, ticaret kastinin ispatlanamamasi, kullanici tanik beyanlarinin celiskisi, paketleme/terazinin tek basina yeterli olmamasi gibi lehe hukuki tezlerle birlestir.
- Davaci/magdur tarafindaysa searchVariants talebi destekleyen sonucu hedeflesin: kabul, onama, tazminat, hak ihlali, ispat yuku veya agirlastirici neden gibi uygun sonuc/ilke kavramlarini kullan.
- Imar, yapi tatil tutanagi, yapi tespit tutanagi, yikim karari, belediye encumeni, ruhsatsiz yapi, orantililik ilkesi veya 3194 sayili Imar Kanunu eksenli dosyalarda bu kavramlari requiredConcepts/supportConcepts icinde mutlaka koru; bunlari genel ifadeye indirgeme.
- negativeConcepts yanlis alana goturecek veya karistirilacak kavramlar olsun.
- preferredSource ceza/is/aile/icra/borclar/ticaret/gayrimenkul/miras icin genelde yargitay, idare/vergi icin danistay, istinaf odakli dosyalarda bam olsun.
- searchSeedText tek satirlik, temiz ve aramaya hazir bir metin olsun.
- searchVariants alanina 2-4 adet operatorlu query yaz; bunlar nesne formatinda olsun: { query, mode }.
- mode degeri strict, broad veya statute olsun.
- strict varyanti en dar ve en guvenli query olsun.
- broad varyanti biraz daha genis ama hala ayni hukuk alaninda kalan query olsun.
- statute varyanti varsa ilgili kanun/madde veya kanun numarasi ile desteklenmis query olsun.
- query stringi gecerli JSON stringi olmali; tirnak kullanirsan \"...\" seklinde kacir.
- searchVariants uzun cumle olmasin; Bedesten icin kisa, operatorlu ve aranabilir olsun.
- + operatoru, tirnak, AND ve OR kullanabilirsin; regex, fuzzy veya proximity kullanma.
- fallbackToNext true olsun.
- Eger yuklenen dosya taranmis, goruntu tabanli veya resimden olusmus bir PDF ise gorunen metni OCR mantigi ile okuyup analiz et. Metin secilemiyor olsa bile yazilar, muhurler, imzalar, tablo basliklari ve sayfa ustbilgilerini dikkate al.`;

export default async function handler(req, res) {
    if (!applyCors(req, res, {
        methods: 'POST, OPTIONS',
        headers: 'Content-Type, Authorization',
    })) {
        return res.status(403).json({ error: 'CORS: Origin not allowed' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    let temporaryEncryptedFilesForCleanup = [];

    try {
        const user = await getAuthenticatedUserFromRequest(req);
        const ai = getGeminiClient();
        const { uploadedFiles, udfTextContent, wordTextContent, userRole } = req.body;
        const safeUploadedFiles = Array.isArray(uploadedFiles) ? uploadedFiles : [];
        const temporaryEncryptedFiles = normalizeTemporaryEncryptedFileRefs(req.body?.temporaryEncryptedFiles);
        const selectedUserRole = typeof userRole === 'string' ? userRole.trim() : '';

        if (safeUploadedFiles.length === 0 && temporaryEncryptedFiles.length === 0 && !udfTextContent && !wordTextContent) {
            return res.status(400).json({ error: 'Analiz edilecek hicbir belge saglanmadi.' });
        }

        const summaryFiles = [
            ...safeUploadedFiles,
            ...temporaryEncryptedFiles,
        ];

        const fileSummaries = summaryFiles
            .map((file, index) => {
                const fileName = String(file?.name || `Belge ${index + 1}`).trim() || `Belge ${index + 1}`;
                const mimeType = String(file?.mimeType || 'bilinmeyen').trim() || 'bilinmeyen';
                const scannedHint = /pdf/i.test(mimeType)
                    ? 'Taranmis/goruntu tabanli PDF olabilir; OCR ile oku.'
                    : /^image\//i.test(mimeType)
                        ? 'Gorsel belge; gorunen metni ve duzeni incele.'
                        : '';
                return `- ${fileName} (${mimeType})${scannedHint ? ` - ${scannedHint}` : ''}`;
            })
            .join('\n');

        const parts = [];

        if (selectedUserRole) {
            parts.push({
                text: [
                    `Secili kullanici rolu: ${selectedUserRole}`,
                    'Bu rol belge metninden tahmin edilen taraf yonune gore onceliklidir.',
                    'Sanik, supheli veya mudafi/savunma rolu varsa legalSearchPacket ve searchVariants lehe savunma emsali arayacak sekilde kurulmalidir.',
                    'Ceza savunmasinda beraat, delil yetersizligi, supheden sanik yararlanir, mahkumiyetin bozulmasi ve suc vasfinin degismesi gibi sonuc sinyallerini arama planina ekle.',
                ].join('\n'),
            });
        }

        if (udfTextContent) {
            parts.push({ text: `UDF Icerigi:\n${udfTextContent}\n\n---\n` });
        }
        if (wordTextContent) {
            parts.push({ text: `Word Icerigi:\n${wordTextContent}\n\n---\n` });
        }

        if (fileSummaries) {
            parts.push({ text: `Yuklenen dosyalar:\n${fileSummaries}\n` });
        }

        if (safeUploadedFiles.length > 0) {
            for (const file of safeUploadedFiles) {
                if (file.mimeType && file.data) {
                    parts.push({
                        inlineData: {
                            mimeType: file.mimeType,
                            data: file.data,
                        },
                    });
                }
            }
        }

        if (temporaryEncryptedFiles.length > 0) {
            temporaryEncryptedFilesForCleanup = getCleanupRefsForUser(temporaryEncryptedFiles, user.id);
            const tempParts = await decryptTemporaryFilesToInlineDataParts(temporaryEncryptedFiles, { userId: user.id });
            parts.push(...tempParts);
        }

        parts.push({ text: 'Lutfen yukaridaki tum belgeleri analiz et ve JSON formatinda sonuc dondur.' });

        // Start streaming response — keeps Vercel connection alive
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('X-Content-Type-Options', 'nosniff');

        const timeoutMs = resolveAnalyzeGlobalTimeoutMs();
        let timeoutTimer;
        let heartbeatTimer;
        let streamAborted = false;

        const abortStream = (errorPayload) => {
            if (streamAborted) return;
            streamAborted = true;
            try {
                res.write(JSON.stringify(errorPayload) + '\n');
            } catch { /* ignore write errors on aborted response */ }
            res.end();
        };

        const writeHeartbeat = () => {
            if (streamAborted || res.writableEnded) return;
            try {
                res.write(JSON.stringify({ type: 'heartbeat' }) + '\n');
            } catch { /* ignore write errors on aborted response */ }
        };

        heartbeatTimer = setInterval(writeHeartbeat, ANALYZE_STREAM_HEARTBEAT_MS);

        const timeoutPromise = new Promise((_, reject) => {
            timeoutTimer = setTimeout(() => {
                console.warn('Analyze Timeout (streaming):', `${timeoutMs}ms`);
                abortStream({
                    type: 'error',
                    error: ANALYZE_TIMEOUT_MESSAGE,
                    code: 'ANALYZE_TIMEOUT',
                });
                reject(createAnalyzeTimeoutError(timeoutMs));
            }, timeoutMs);
        });

        try {
            const responseStream = await Promise.race([
                streamAnalysisWithFallback(ai, parts),
                timeoutPromise,
            ]);

            for await (const chunk of responseStream) {
                if (streamAborted) break;

                const candidate = chunk.candidates?.[0];
                if (candidate?.content?.parts) {
                    for (const part of candidate.content.parts) {
                        if (part.text) {
                            res.write(JSON.stringify({ type: 'chunk', text: part.text }) + '\n');
                        }
                    }
                }
            }

            if (!streamAborted) {
                res.write(JSON.stringify({ type: 'done' }) + '\n');
                res.end();
            }
        } catch (streamError) {
            if (isAnalyzeTimeoutError(streamError)) {
                return res;
            }
            if (!streamAborted) {
                console.error('Analyze Stream Error:', streamError);
                abortStream({
                    type: 'error',
                    error: getSafeErrorMessage(streamError, 'Analiz sirasinda bir hata olustu.'),
                    code: streamError?.code || 'ANALYZE_STREAM_ERROR',
                });
            }
        } finally {
            clearTimeout(timeoutTimer);
            clearInterval(heartbeatTimer);
        }
    } catch (error) {
        // Pre-stream errors (auth, validation, client init) — headers not sent yet
        if (!res.headersSent) {
            if (isAnalyzeTimeoutError(error)) {
                console.warn('Analyze Timeout:', error?.message || error);
                return res.status(504).json({
                    error: ANALYZE_TIMEOUT_MESSAGE,
                    code: 'ANALYZE_TIMEOUT',
                });
            }
            console.error('Analyze Error:', error);
            res.status(error?.status || 500).json({ error: getSafeErrorMessage(error, 'Internal Server Error') });
        } else {
            res.end();
        }
    } finally {
        if (temporaryEncryptedFilesForCleanup.length > 0) {
            await cleanupTemporaryUploadRefs(temporaryEncryptedFilesForCleanup);
        }
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function streamAnalysisWithFallback(ai, parts) {
    const primaryModels = [MODEL_NAME];
    const fallbackModels = GEMINI_ANALYZE_FALLBACK_MODEL_NAME && GEMINI_ANALYZE_FALLBACK_MODEL_NAME !== MODEL_NAME
        ? [GEMINI_ANALYZE_FALLBACK_MODEL_NAME]
        : [];
    const attempts = [
        ...primaryModels.map((model) => ({ model, retries: 1 })),
        ...fallbackModels.map((model) => ({ model, retries: 0 })),
    ];

    let lastError;

    for (const attempt of attempts) {
        for (let i = 0; i <= attempt.retries; i += 1) {
            try {
                return await ai.models.generateContentStream({
                    model: attempt.model,
                    contents: [{ role: 'user', parts }],
                    config: { systemInstruction: ANALYZE_SYSTEM_INSTRUCTION },
                });
            } catch (error) {
                lastError = error;
                const status = Number(error?.status || error?.response?.status || 0);
                const code = String(error?.code || error?.error?.status || '').toUpperCase();
                const retryable = status === 503 || code === 'UNAVAILABLE';
                if (!retryable || i === attempt.retries) break;
                await sleep(300 * (i + 1));
            }
        }
    }

    throw lastError || new Error('analysis_generation_failed');
}
