/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/legal/embeddingReranker.js', () => ({
    isEmbeddingRerankEnabled: vi.fn(() => false),
    getEmbedding: vi.fn(),
    computeEmbeddingScore: vi.fn(async () => 0),
    mergeDocumentScores: vi.fn(({
        lexicalScore = 0,
        embeddingScore = 0,
        proceduralShellBias = false,
    } = {}) => {
        const normalizedLexical = Math.min(Math.max(Number(lexicalScore || 0) / 1000, 0), 1);
        const normalizedEmbedding = Math.min(Math.max(Number(embeddingScore || 0), 0), 1);
        return proceduralShellBias
            ? Math.min(0.39, normalizedLexical * 0.35)
            : (normalizedLexical * 0.65) + (normalizedEmbedding * 0.35);
    }),
}));

const createJsonResponse = (payload, status = 200) =>
    new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const createDocumentResponse = (text, mimeType = 'text/plain') =>
    createJsonResponse({
        data: {
            content: Buffer.from(text, 'utf-8').toString('base64'),
            mimeType,
        },
    });

const createSearchPayload = (emsalKararList = []) => ({
    data: {
        emsalKararList,
        total: emsalKararList.length,
    },
});

const createBedestenFetchMock = ({
    searchPayloads = [],
    documentTexts = [],
    documentTextsById = {},
} = {}) => {
    let searchIndex = 0;
    let documentIndex = 0;

    return vi.fn().mockImplementation((url, options = {}) => {
        const normalizedUrl = String(url || '');
        if (normalizedUrl.includes('searchDocuments')) {
            const payload = searchPayloads[searchIndex] || createSearchPayload([]);
            searchIndex += 1;
            return Promise.resolve(createJsonResponse(payload));
        }

        if (normalizedUrl.includes('getDocumentContent')) {
            let documentId = '';
            try {
                documentId = String(JSON.parse(String(options?.body || '{}'))?.data?.documentId || '');
            } catch {
                documentId = '';
            }
            const text = documentId && Object.prototype.hasOwnProperty.call(documentTextsById, documentId)
                ? documentTextsById[documentId]
                : documentTexts[documentIndex] || '';
            documentIndex += 1;
            return Promise.resolve(createDocumentResponse(text));
        }

        throw new Error(`Unexpected fetch url: ${normalizedUrl}`);
    });
};

describe('simpleBedestenService', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('GEMINI_LEGAL_QUERY_EXPANSION_API_KEY', '');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
    });

    afterEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it('derives Bedesten 429 cooldown from Retry-After when present', async () => {
        vi.stubEnv('LEGAL_BEDESTEN_REQUEST_THROTTLE_MS', '1000');
        vi.stubEnv('LEGAL_BEDESTEN_429_COOLDOWN_MS', '2000');
        vi.stubEnv('LEGAL_BEDESTEN_429_MAX_COOLDOWN_MS', '10000');

        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const delayMs = __testables.getBedestenRateLimitDelayMs({
            status: 429,
            headers: new Headers({ 'Retry-After': '5' }),
        });

        expect(delayMs).toBe(5000);
    }, 30000);

    it('does not retry the same Bedesten request after HTTP 429 by default', async () => {
        vi.stubEnv('LEGAL_BEDESTEN_REQUEST_THROTTLE_MS', '0');
        vi.stubEnv('LEGAL_BEDESTEN_429_COOLDOWN_MS', '0');
        vi.stubEnv('LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT', '1');
        vi.stubEnv('LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT', '3');
        vi.stubEnv('LEGAL_KARAKAZI_HYBRID', '0');

        const fetchMock = vi.fn().mockImplementation((url) => {
            if (String(url || '').includes('searchDocuments')) {
                return Promise.resolve(new Response('{}', {
                    status: 429,
                    statusText: 'Too Many Requests',
                    headers: { 'Retry-After': '1' },
                }));
            }
            throw new Error(`Unexpected fetch url: ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);
        const { searchLegalDecisionsViaSimpleBedesten } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'tuketici ayipli arac bedel iadesi',
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'tuketici',
                queryMode: 'long_fact',
                requiredConcepts: ['ayipli mal', 'bedel iadesi'],
                searchVariants: [{ query: 'ayipli mal bedel iadesi', mode: 'test' }],
            },
        });

        const bedestenSearchCalls = fetchMock.mock.calls.filter(([url]) =>
            String(url || '').includes('searchDocuments')
        );
        expect(bedestenSearchCalls).toHaveLength(1);
        expect(payload.results).toEqual([]);
        expect(payload.retrievalDiagnostics.rateLimitedAttemptCount).toBe(1);
    }, 15000);

    it('uses HTTP-only search and returns bedesten diagnostics', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'http-1',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '9. Hukuk Dairesi',
                        esasNo: '2024/91',
                        kararNo: '2024/145',
                        kararTarihiStr: '10.03.2024',
                    },
                ]),
                createSearchPayload([
                    {
                        documentId: 'http-1',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '9. Hukuk Dairesi',
                        esasNo: '2024/91',
                        kararNo: '2024/145',
                        kararTarihiStr: '10.03.2024',
                    },
                ]),
            ],
            documentTexts: [
                'Ise iade, gecersiz fesih ve ise baslatmama tazminati esastan degerlendirilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Ise iade ve gecersiz fesih nedeniyle ise baslatmama tazminati talebi.',
            filters: { searchArea: 'hukuk' },
            searchMode: 'pro',
        });

        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(payload.results).toHaveLength(1);
        expect(payload.results[0].documentId).toBe('http-1');
        expect(payload.retrievalDiagnostics.provider).toBe('http');
        expect(payload.retrievalDiagnostics.contentRerankApplied).toBe(true);
    }, 25000);

    it('keeps target chamber matches above same-family mismatches in final ordering', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'wrong-h12',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '12. Hukuk Dairesi',
                        esasNo: '2006/10799',
                        kararNo: '2006/13163',
                        kararTarihiStr: '20.09.2005',
                    },
                    {
                        documentId: 'right-h3',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '3. Hukuk Dairesi',
                        esasNo: '2025/2456',
                        kararNo: '2026/336',
                        kararTarihiStr: '22.01.2026',
                    },
                ]),
                createSearchPayload([
                    {
                        documentId: 'wrong-h12',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '12. Hukuk Dairesi',
                        esasNo: '2006/10799',
                        kararNo: '2006/13163',
                        kararTarihiStr: '20.09.2005',
                    },
                    {
                        documentId: 'right-h3',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '3. Hukuk Dairesi',
                        esasNo: '2025/2456',
                        kararNo: '2026/336',
                        kararTarihiStr: '22.01.2026',
                    },
                ]),
            ],
            documentTexts: [
                'Bosanma ilami, nafaka ve kesinlesme nedeniyle icra takibi degerlendirilmistir.',
                'Kiraci kira bedelini odememis, TBK 315 kapsaminda temerrut ve tahliye sartlari degerlendirilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Kiracim kirasini odemiyor, temerrut nedeniyle tahliye istiyorum.',
            filters: { searchArea: 'auto', birimAdiCandidates: ['H3'] },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'borclar',
                caseType: 'borclar_kira',
                searchSeedText: 'kira temerrut tahliye',
                requiredConcepts: ['kira', 'temerrut', 'tahliye'],
                supportConcepts: ['TBK 315', 'ihtarname'],
                negativeConcepts: ['bosanma', 'nafaka'],
            },
        });

        expect(payload.results).toHaveLength(1);
        expect(payload.results[0].daire).toBe('3. Hukuk Dairesi');
        expect(payload.results[0].documentId).toBe('right-h3');
        expect(payload.retrievalDiagnostics.semanticPrecisionGateApplied).toBe(true);
    }, 15000);

    it('keeps caseType routing semantic instead of forcing a manual chamber', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'kira-h3',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '3. Hukuk Dairesi',
                        esasNo: '2026/101',
                        kararNo: '2026/202',
                        kararTarihiStr: '22.01.2026',
                    },
                ]),
            ],
            documentTexts: [
                'Kiraci kira bedelini odememis, TBK 315 kapsaminda temerrut ve kiralananin tahliyesi sartlari incelenmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Kira bedeli odenmedigi icin temerrut nedeniyle tahliye.',
            filters: { searchArea: 'auto' },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'borclar',
                caseType: 'borclar_kira',
                searchSeedText: 'kira temerrut tahliye',
                requiredConcepts: ['kira', 'temerrut', 'tahliye'],
                supportConcepts: ['TBK 315', 'ihtarname'],
            },
        });

        expect(payload.results[0].daire).toBe('3. Hukuk Dairesi');
        expect(payload.retrievalDiagnostics.birimAdiCandidates).toEqual(expect.arrayContaining(['H3']));
        expect(payload.retrievalDiagnostics.selectedBirimAdi).toBe('H3');
        expect(payload.retrievalDiagnostics.routingMode).toBe('source_first');
        expect(payload.retrievalDiagnostics.explicitBirimIntent).toBe(false);
    }, 15000);

    it('builds multiple packet-derived retrieval and recovery queries', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const packet = {
            searchVariants: [
                { query: '+"6284" +"uzaklastirma" +"tedbir"' },
                { query: '+"zorlama hapsi" +"6284" +"tedbir"' },
                { query: '+"aile mahkemesi" +"6284" +"itiraz"' },
            ],
            requiredConcepts: ['6284', 'zorlama hapsi'],
            supportConcepts: ['tedbir karari', 'aile mahkemesi'],
        };

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'aile',
            rawText: '6284 kapsaminda zorlama hapsi ve uzaklastirma tedbiri',
            querySeedText: '6284 zorlama hapsi',
            packet,
            phaseOneQueries: ['faz-1-a', 'faz-1-b', 'faz-1-c'],
            phaseTwoQueries: ['faz-2-a', 'faz-2-b'],
            queryVariants: ['variant-a', 'variant-b', 'variant-c'],
        });
        const recoveryQueries = __testables.buildZeroResultRecoveryQueries({
            primaryDomain: 'aile',
            rawText: '6284 kapsaminda zorlama hapsi ve uzaklastirma tedbiri',
            querySeedText: '6284 zorlama hapsi',
            packet,
        });

        expect(retrievalQueries).toEqual(expect.arrayContaining([
            '+"6284" +"uzaklastirma" +"tedbir"',
            '+"zorlama hapsi" +"6284" +"tedbir"',
            '+"aile mahkemesi" +"6284" +"itiraz"',
        ]));
        expect(recoveryQueries.join(' ')).toContain('zorlama hapsi');
        expect(recoveryQueries.join(' ')).toContain('tedbir karari');
    });

    it('puts exact packet and planner anchors before broad recall queries for short issues', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText: 'TCK 105 kapsaminda cinsel taciz sucu, magdur beyani ve sanik savunmasi tartisiliyor.',
            querySeedText: 'TCK 105 cinsel taciz magdur beyani',
            packet: {
                requiredConcepts: ['cinsel taciz', 'TCK 105'],
                supportConcepts: ['magdur beyani'],
                searchVariants: [
                    { query: '"cinsel taciz"+"TCK 105"+"magdur beyani"' },
                ],
            },
            phaseOneQueries: ['"cinsel taciz"+"TCK 105"'],
            phaseTwoQueries: ['cinsel taciz magdur beyani'],
            queryVariants: ['cinsel saldiri magdur beyani'],
        });

        const firstTwo = retrievalQueries.slice(0, 2).join(' ').toLocaleLowerCase('tr-TR');
        expect(firstTwo).toContain('cinsel taciz');
        expect(firstTwo).toContain('tck 105');
        expect(firstTwo).not.toContain('cinsel saldiri');
        expect(firstTwo).not.toContain('tck 103');
    });

    it('keeps over-broad single-token fallbacks out of long document retrieval queries', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'idare',
            rawText: 'Kamu ihalesi asiri dusuk teklif aciklamasi, yasaklama karari, yaklasik maliyet ve ihale disi birakma uzun dosya anlatimi.',
            querySeedText: 'kamu ihalesi asiri dusuk teklif yasaklama',
            packet: {
                queryMode: 'case_file',
                requiredConcepts: ['kamu', 'ihalesi', 'asiri', 'dusuk', 'teklif'],
                searchVariants: [
                    { query: 'kamu' },
                    { query: 'kamu ihalesi asiri dusuk teklif' },
                ],
            },
            phaseOneQueries: ['"kamu"'],
            phaseTwoQueries: ['kamu'],
            queryVariants: ['kamu'],
        });

        expect(retrievalQueries.map((query) => query.replace(/"/g, ''))).not.toContain('kamu');
        expect(retrievalQueries.join(' ')).toContain('kamu ihalesi');
    });

    it('keeps employment performance dismissal long text in labor domain despite disciplinary-word noise', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const rawText = [
            'Belirsiz süreli iş sözleşmesi performans düşüklüğü gerekçesiyle feshedilmiştir.',
            'İşveren objektif kriter göstermemiş, savunma almamış ve performans iyileştirme planı uygulamamıştır.',
            'İşçi daha önce disiplin cezası almamıştır ve mobbing iddiası sonrası işe iade talep etmektedir.',
        ].join(' ');
        const querySeedText = __testables.compactSimpleLegalQuery(rawText);

        expect(__testables.inferPrimaryDomain({
            effectiveText: [querySeedText, rawText].join(' '),
            source: 'all',
            filters: { searchArea: 'auto' },
        })).toBe('is_hukuku');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'is_hukuku',
            rawText,
            querySeedText,
            longTextSemanticMode: true,
        });
        const joinedQueries = retrievalQueries.join(' ').toLocaleLowerCase('tr-TR');
        expect(joinedQueries).toContain('performans');
        expect(joinedQueries).toContain('objektif kriter');
        expect(joinedQueries).toContain('savunma');
    });

    it('adds statute anchors for long ceza drug searches without relying on manual recall', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText: 'Sanik hakkinda TCK 188 kapsaminda uyusturucu madde ticareti, metamfetamin ve sentetik kannabinoid delilleri tartisilmaktadir.',
            querySeedText: 'uyusturucu madde ticareti sentetik kannabinoid kriminal rapor',
            packet: {
                queryMode: 'case_file',
                requiredConcepts: ['uyusturucu madde ticareti', 'sentetik kannabinoid', 'kriminal rapor'],
                searchVariants: [
                    { query: 'uyusturucu madde ticareti sentetik kannabinoid kriminal rapor' },
                ],
            },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        expect(retrievalQueries).toContain('"tck 188"');
    });

    it('uses packet required concepts as the first short-issue query when no search variant exists', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText: 'TCK 105 kapsaminda cinsel taciz sucu, magdur beyani ve sanik savunmasi tartisiliyor.',
            querySeedText: 'TCK 105 cinsel taciz magdur beyani',
            packet: {
                requiredConcepts: ['cinsel taciz', 'TCK 105'],
                supportConcepts: ['magdur beyani'],
            },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: ['cinsel saldiri magdur beyani'],
        });

        const firstQuery = retrievalQueries[0].toLocaleLowerCase('tr-TR');
        expect(firstQuery).toContain('cinsel taciz');
        expect(firstQuery).toContain('tck 105');
        expect(firstQuery).not.toContain('cinsel saldiri');
        expect(firstQuery).not.toContain('tck 103');
    });

    it('uses planner phase-one exact anchors before broad short-issue query variants', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText: 'TCK 105 kapsaminda cinsel taciz sucu, magdur beyani ve sanik savunmasi tartisiliyor.',
            querySeedText: 'TCK 105 cinsel taciz magdur beyani',
            packet: null,
            phaseOneQueries: ['"cinsel taciz"+"TCK 105"'],
            phaseTwoQueries: ['cinsel taciz magdur beyani'],
            queryVariants: ['cinsel saldiri magdur beyani'],
        });

        const firstQuery = retrievalQueries[0].toLocaleLowerCase('tr-TR');
        expect(firstQuery).toContain('cinsel taciz');
        expect(firstQuery).toContain('tck 105');
        expect(firstQuery).not.toContain('cinsel saldiri');
        expect(firstQuery).not.toContain('tck 103');
    });

    it('keeps anayasa retrieval focused and excludes unrelated ceza recall variants', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const packet = {
            searchVariants: [
                { query: '+"bireysel basvuru" +"makul sure" +"hak ihlali"' },
                { query: '+"makul surede yargilanma" +"manevi tazminat" +"ihlal"' },
            ],
            requiredConcepts: ['bireysel basvuru', 'makul sure'],
            supportConcepts: ['hak ihlali', 'manevi tazminat'],
        };

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'anayasa',
            rawText: 'Bireysel basvuru makul surede yargilanma hakki manevi tazminat',
            querySeedText: 'bireysel basvuru makul sure',
            packet,
            phaseOneQueries: ['birden fazla kisiye', 'ayni anda', 'tek eylem'],
            queryVariants: ['"anayasa mahkemesi"+"makul sure"'],
        });
        const recoveryQueries = __testables.buildZeroResultRecoveryQueries({
            primaryDomain: 'anayasa',
            rawText: 'Bireysel basvuru makul surede yargilanma hakki manevi tazminat',
            querySeedText: 'bireysel basvuru makul sure',
            packet,
        });

        expect(retrievalQueries.length).toBeLessThanOrEqual(8);
        expect(recoveryQueries.length).toBeLessThanOrEqual(4);
        expect(retrievalQueries.join(' ')).toContain('makul sure');
        expect(retrievalQueries.join(' ')).not.toContain('birden fazla kisiye');
        expect(retrievalQueries.join(' ')).not.toContain('tek eylem');
    });

    it('adds fact-pattern query profile variants for known partial benchmark cases', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'is_hukuku',
            rawText: 'Is kazasi, meslek hastaligi, SGK rucu alacagi ve kusur orani',
            querySeedText: 'SGK rucu alacagi is kazasi kusur orani',
            packet: null,
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        const haystack = retrievalQueries.join(' ').toLocaleLowerCase('tr-TR');
        expect(haystack).toContain('sgk rucu');
        expect(haystack).not.toContain('5510');
        expect(haystack).toContain('kusur orani');
    });

    it('extracts Bedesten search clauses from long arsa payi fact text without fixture concepts', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = [
            'Arsa sahibi ile yuklenici arasinda arsa payi karsiligi insaat sozlesmesi yapilmistir.',
            'Yuklenici bagimsiz bolumleri gec teslim etmis, ortak alanlarda eksik imalat birakmis ve ayipli is savunmasi tartisilmistir.',
            'Arsa sahibi kira kaybi, gecikme tazminati ve eksik ifa bedeli talep etmektedir.',
            'Yuklenici ise belediye ruhsati ve proje tadilatini gecikme nedeni olarak gostermektedir.',
        ].join(' ');
        const querySeedText = __testables.compactSimpleLegalQuery(rawText);

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'borclar',
            rawText,
            querySeedText,
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        const haystack = retrievalQueries.join(' ').toLocaleLowerCase('tr-TR');
        expect(querySeedText.length).toBeLessThanOrEqual(120);
        expect(haystack).toContain('arsa payi karsiligi insaat');
        expect(haystack).toContain('yuklenici');
        expect(haystack).toContain('eksik ifa');
        expect(haystack).toContain('gecikme tazminati');
    });

    it('puts legal remedy concepts before evidence and object fragments in long fact retrieval', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const arsaText = [
            'Arsa sahibi ile yuklenici arasinda arsa payi karsiligi insaat sozlesmesi yapilmistir.',
            'Yuklenici bagimsiz bolumleri gec teslim etmis, ortak alanlarda eksik imalat ve ayipli is vardir.',
            'Arsa sahibi gecikme tazminati, eksik isler bedeli ve kira kaybi istemektedir.',
            'Dosyada noter sozlesmesi, ruhsat belgeleri, tespit raporu ve teknik bilirkisi raporlari bulunmaktadir.',
        ].join(' ');
        const tuketiciText = [
            'Tuketici ikinci el satin aldigi aracin motor arizasi nedeniyle ayipli arac oldugunu ileri surmektedir.',
            'Ekspertiz raporu, servis kayitlari ve onceki hasar tartisilmaktadir.',
            'Alici sozlesmeden donme, bedel iadesi ve maddi tazminat talep etmektedir.',
            'Emsal gizli ayip, ayipli arac ve bedel iadesi kavramlarini yakalamalidir.',
        ].join(' ');

        const arsaQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'borclar',
            rawText: arsaText,
            querySeedText: __testables.compactSimpleLegalQuery(arsaText),
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });
        const tuketiciQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'tuketici',
            rawText: tuketiciText,
            querySeedText: __testables.compactSimpleLegalQuery(tuketiciText),
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        expect(arsaQueries[0]).toContain('arsa payi karsiligi insaat');
        expect(arsaQueries[0]).toContain('gecikme tazminati');
        expect(arsaQueries[0]).not.toContain('bagimsiz bolum');
        expect(tuketiciQueries[0]).toContain('bedel iadesi');
        expect(tuketiciQueries[0]).toContain('ayipli arac');
        expect(tuketiciQueries[0].indexOf('ayipli arac')).toBeLessThan(tuketiciQueries[0].indexOf('servis kayitlari'));
        expect(tuketiciQueries[0]).not.toContain('ekspertiz');
    });

    it('keeps long criminal fact text in ceza domain without drifting into generic expansions', async () => {
        vi.stubEnv('LEGAL_DISABLE_DOMAIN_SKILLS', '1');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = [
            'Sanik hakkinda TCK 105 kapsaminda cinsel taciz sucu isnadi vardir.',
            'Magdur, isyerinde ve sosyal medya uzerinden israrli mesajlar atildigini belirtmistir.',
            'Sanik ise mesajlarin karsilikli sohbet oldugunu ve taciz kastinin bulunmadigini savunmaktadir.',
            'Emsal kararlar TCK 105, cinsel taciz, magdur beyaninin guvenilirligi ve dijital mesaj delili konularini birlikte ele almalidir.',
        ].join(' ');

        const inferredDomain = __testables.inferPrimaryDomain({
            effectiveText: rawText,
            source: 'all',
            filters: { searchArea: 'auto' },
        });
        const compacted = __testables.compactSimpleLegalQuery(rawText);
        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: inferredDomain,
            rawText,
            querySeedText: compacted,
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: ['birden fazla kisiye', 'ayni anda', 'tek eylem'],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        const haystack = retrievalQueries.join(' ').toLocaleLowerCase('tr-TR');
        expect(inferredDomain).toBe('ceza');
        expect(haystack).toContain('tck 105');
        expect(haystack).toContain('cinsel taciz');
        expect(haystack).toContain('magdur beyani');
        expect(haystack).not.toContain('birden fazla kisiye');
        expect(haystack).not.toContain('ayni anda');
        expect(haystack).not.toContain('tek eylem');
        expect(haystack).not.toMatch(/\bise mesajlarin\b/);
    });

    it('keeps long idare, vergi and miras texts out of generic ceza or tapu routing', async () => {
        vi.stubEnv('LEGAL_DISABLE_DOMAIN_SKILLS', '1');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const cases = [
            {
                expected: 'idare',
                text: 'Davaci memur hakkinda disiplin sorusturmasi acilmis, savunma hakki tartisilmadan disiplin cezasi verilmistir.',
            },
            {
                expected: 'vergi',
                text: 'Davaci sirket hakkinda sahte fatura ve KDV indirimi nedeniyle vergi ziyai cezali tarhiyat yapilmistir.',
            },
            {
                expected: 'miras',
                text: 'Davaci mirasci, muris muvazaasi yaninda tenkis, sakli pay, miras payi ve tereke paylasimi talep etmektedir.',
            },
        ];

        for (const item of cases) {
            expect(__testables.inferPrimaryDomain({
                effectiveText: item.text,
                source: 'all',
                filters: { searchArea: 'auto' },
            })).toBe(item.expected);
        }
    });

    it('prioritizes strong 6284 and public procurement domain anchors over noisy long-text terms', async () => {
        vi.stubEnv('LEGAL_DISABLE_DOMAIN_SKILLS', '1');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const protectionText = [
            'Basvuran es 6284 sayili Kanun kapsaminda uzaklastirma ve koruyucu tedbir istemektedir.',
            'Karsi taraf tedbir kararina ragmen telefonla tehdit etmis, mala zarar vermis ve ortak konuta yaklasmistir.',
            'Daha once verilen tedbirin ihlali nedeniyle zorlama hapsi sartlari tartisilmaktadir.',
        ].join(' ');
        const procurementText = [
            'Kamu ihalesinde asiri dusuk teklif aciklamasinin reddi nedeniyle ihale disi birakma islemi tesis edilmistir.',
            'Yaklasik maliyet bilesenleri, yasaklama karari ve ihale kararinin iptali talebi tartisilmaktadir.',
            'Idare, sozlesmeye aykirilik ve tazminat iddialarini da ileri surmektedir.',
        ].join(' ');

        expect(__testables.inferPrimaryDomain({
            effectiveText: protectionText,
            source: 'all',
            filters: { searchArea: 'auto' },
        })).toBe('aile');
        expect(__testables.inferPrimaryDomain({
            effectiveText: procurementText,
            source: 'all',
            filters: { searchArea: 'auto' },
        })).toBe('idare');
    });

    it('treats muris-tapu cancellation as property unless inheritance remedies dominate', async () => {
        vi.stubEnv('LEGAL_DISABLE_DOMAIN_SKILLS', '1');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        expect(__testables.inferPrimaryDomain({
            effectiveText: 'Muris muvazaasi nedeniyle tapu iptali ve tescil, tasinmaz devri ve tapu kaydi tartisiliyor.',
            source: 'all',
            filters: { searchArea: 'auto' },
        })).toBe('gayrimenkul');

        expect(__testables.inferPrimaryDomain({
            effectiveText: 'Muris muvazaasi yaninda tenkis, sakli pay, miras payi ve tereke paylasimi tartisiliyor.',
            source: 'all',
            filters: { searchArea: 'auto' },
        })).toBe('miras');
    });

    it('keeps generic 6284 matches away from unrelated protective-tedbir decisions', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const acceptsGenericProtectiveTedbir = __testables.passesStrictQueryPrecisionGate({
            result: {
                source: 'yargitay',
                daire: '4. Hukuk Dairesi',
                title: '4. Hukuk Dairesi 2021/1 E.',
                summaryText: 'Trafik kazasi kaynakli tazminat dosyasinda koruyucu tedbir suresi tartisilmistir.',
                contentMatchedQueryCore: ['koruyucu tedbir'],
                contentMatchedSubstantive: ['koruyucu tedbir'],
                matchedSupportConcepts: ['koruyucu tedbir'],
                queryCoreSignalCount: 2,
                queryTokenSignalCount: 4,
                contentScore: 180,
            },
            primaryDomain: 'aile',
            subdomain: 'aile_6284',
            mustConcepts: ['6284', 'uzaklastirma'],
            strictMatchMode: 'must_support',
        });

        expect(acceptsGenericProtectiveTedbir).toBe(false);
    });

    it('selects the successful query variant with the strongest packet core coverage for diagnostics', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const selected = __testables.selectBestSuccessfulQueryVariant({
            current: {
                query: 'ise iade ihbar tazminati',
                resultCount: 18,
                order: 0,
            },
            candidate: {
                query: 'performans dusuklugu objektif kriter savunma alinmadan fesih gecersiz fesih',
                resultCount: 2,
                order: 1,
            },
            packet: {
                requiredConcepts: ['performans dusuklugu', 'objektif kriter', 'savunma alinmadan fesih'],
                supportConcepts: ['gecersiz fesih', 'ise iade'],
            },
        });

        expect(selected.query).toContain('performans dusuklugu');
        expect(selected.coreCoverageScore).toBeGreaterThan(0);
        expect(selected.coreCoverageScore).toBeGreaterThan(
            __testables.scoreQueryVariantCoreCoverage({
                query: 'ise iade ihbar tazminati',
                packet: {
                    requiredConcepts: ['performans dusuklugu', 'objektif kriter', 'savunma alinmadan fesih'],
                    supportConcepts: ['gecersiz fesih', 'ise iade'],
                },
            }).score
        );
    });

    it('does not let kira kaybi push long arsa payi searches into kira tahliye recall', async () => {
        vi.stubEnv('LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT', '6');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = [
            'Arsa sahibi ile yuklenici arasinda arsa payi karsiligi insaat sozlesmesi yapilmistir.',
            'Yuklenici insaati suresinde tamamlamamis, bagimsiz bolumleri eksik ve ayipli teslim etmistir.',
            'Arsa sahibi gec teslim nedeniyle kira kaybi ve gecikme tazminati talep etmektedir.',
            'Aranan emsal arsa payi karsiligi insaat sozlesmesi, yuklenicinin temerrudu, ayipli is, eksik ifa ve gecikme tazminati kavramlarini birlikte degerlendiren Yargitay kararidir.',
        ].join(' ');
        const querySeedText = __testables.compactSimpleLegalQuery(rawText);

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'borclar',
            rawText,
            querySeedText,
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        const firstSix = retrievalQueries.slice(0, 6).join(' ').toLocaleLowerCase('tr-TR');
        expect(firstSix).toContain('arsa payi karsiligi insaat');
        expect(firstSix).toContain('gecikme tazminati');
        expect(firstSix).not.toContain('tbk 315');
        expect(firstSix).not.toContain('temerrut nedeniyle tahliye');
    }, 15000);

    it('prioritizes long-text packet concepts before background family recall queries', async () => {
        vi.stubEnv('LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT', '6');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'aile',
            rawText: [
                'Taraflar arasinda bosanma, velayet ve nafaka cekismesi arka planda devam etmektedir.',
                'Asil aranan emsal 6284 kapsaminda koruyucu tedbir, uzaklastirma ve ortak konut kararidir.',
            ].join(' '),
            querySeedText: '6284 koruyucu tedbir ortak konut',
            packet: {
                queryMode: 'long_fact',
                requiredConcepts: ['6284 koruyucu tedbir', 'ortak konut'],
                supportConcepts: ['uzaklastirma karari', 'aile mahkemesi'],
            },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        const firstThree = retrievalQueries.slice(0, 3).join(' ').toLocaleLowerCase('tr-TR');
        expect(firstThree).toContain('6284');
        expect(firstThree).toContain('ortak konut');
        expect(firstThree).not.toContain('bosanma');
        expect(firstThree).not.toContain('nafaka');
    }, 15000);

    it('puts deterministic long-text terms before generated profile n-grams when packet is absent', async () => {
        vi.stubEnv('LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT', '6');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const rawText = [
            'Basvuran es, 6284 sayili Kanun kapsaminda siddet uygulayan karsi tarafin musterek konuttan uzaklastirilmasini talep etmektedir.',
            'Daha onceki tedbir kararinin ihlal edildigi ileri surulerek zorlama hapsi de talep edilmistir.',
            'Aranan emsal, 6284, uzaklastirma, musterek konutun tahsisi, koruyucu tedbir ve zorlama hapsi sartlarini birlikte degerlendirmelidir.',
        ].join(' ');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'aile',
            rawText,
            querySeedText: __testables.compactSimpleLegalQuery(rawText),
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        const firstTwo = retrievalQueries.slice(0, 2).join(' ').toLocaleLowerCase('tr-TR');
        expect(firstTwo).toContain('6284');
        expect(firstTwo).toContain('uzaklastirma');
        expect(firstTwo).toContain('zorlama hapsi');
        expect(firstTwo).not.toContain('konuttan uzaklastirilmasini');
    }, 15000);

    it('uses deterministic 6284 concepts as rerank must signals instead of party boilerplate', async () => {
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const rawText = [
            'Basvuran es, 6284 sayili Kanun kapsaminda siddet uygulayan karsi tarafin musterek konuttan uzaklastirilmasini talep etmektedir.',
            'Daha onceki tedbir kararinin ihlal edildigi ileri surulerek zorlama hapsi de talep edilmistir.',
            'Aranan emsal, 6284, uzaklastirma, musterek konutun tahsisi, koruyucu tedbir ve zorlama hapsi sartlarini birlikte degerlendirmelidir.',
        ].join(' ');

        const signals = await __testables.buildDocumentRerankSignals({
            primaryDomain: 'aile',
            rawText,
            querySeedText: __testables.compactSimpleLegalQuery(rawText),
            packet: { queryMode: 'long_fact' },
            agentBundle: { analysis: {}, queryPlan: {} },
        });

        const mustHaystack = signals.mustSignals.join(' ').toLocaleLowerCase('tr-TR');
        const coreHaystack = signals.queryCorePhraseSignals.join(' ').toLocaleLowerCase('tr-TR');
        expect(mustHaystack).toContain('6284');
        expect(mustHaystack).toContain('zorlama hapsi');
        expect(coreHaystack).toContain('uzaklastirma');
        expect(mustHaystack).not.toContain('karsi taraf');
        expect(coreHaystack).not.toContain('konuttan uzaklastirilmasini');
    }, 15000);

    it('keeps broad long-text recovery queries inside the first two recovery attempts', async () => {
        vi.stubEnv('LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT', '2');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const cezaRecovery = __testables.buildZeroResultRecoveryQueries({
            primaryDomain: 'ceza',
            rawText: 'TCK 188 uyusturucu madde ticareti, ticaret kasti ve kullanmak icin bulundurma ayrimi',
            querySeedText: 'TCK 188 uyusturucu madde ticareti ticaret kasti kullanmak icin bulundurma',
            packet: { queryMode: 'long_fact' },
        });
        const isRecovery = __testables.buildZeroResultRecoveryQueries({
            primaryDomain: 'is_hukuku',
            rawText: 'Is kazasi, SGK rucu alacagi, kusur orani ve 5510 21',
            querySeedText: 'is kazasi SGK rucu kusur orani 5510 21',
            packet: { queryMode: 'long_fact' },
        });
        const arsaRecovery = __testables.buildZeroResultRecoveryQueries({
            primaryDomain: 'borclar',
            rawText: 'Arsa payi karsiligi insaat, yuklenici temerrudu, eksik ifa, ayipli is ve gecikme tazminati',
            querySeedText: 'arsa payi karsiligi insaat yuklenici eksik ifa ayipli is gecikme tazminati',
            packet: { queryMode: 'long_fact' },
        });

        const cezaRecoveryText = cezaRecovery.join(' ').toLocaleLowerCase('tr-TR');
        expect(cezaRecoveryText).toContain('uyusturucu');
        expect(cezaRecoveryText).toContain('madde ticareti');
        expect(isRecovery.join(' ').toLocaleLowerCase('tr-TR')).toContain('sgk rucu');
        expect(arsaRecovery.join(' ').toLocaleLowerCase('tr-TR')).toContain('arsa payi karsiligi insaat');
    }, 15000);

    it('adds relaxed recovery pairs from extracted long-text terms without packet fixtures', async () => {
        vi.stubEnv('LEGAL_MANUAL_RECALL_ENABLED', '0');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const rawText = [
            'Davaci isci, performans dusuklugu gerekcesiyle is sozlesmesinin feshedildigini, ancak feshin gecersiz oldugunu ileri surmektedir.',
            'Davaci, savunmasi alinmadan fesih yapildigini, hedeflerin objektif belirlenmedigini ve feshin son care ilkesine aykiri oldugunu belirtmektedir.',
            'Aranan emsal, ise iade davalarinda performans dusuklugu, savunma alinmadan fesih, objektif kriter, tutarlilik ve olcululuk konularini birlikte degerlendirmelidir.',
        ].join(' ');

        const recoveryQueries = __testables.buildZeroResultRecoveryQueries({
            primaryDomain: 'is_hukuku',
            rawText,
            querySeedText: __testables.compactSimpleLegalQuery(rawText),
            packet: null,
        });
        const queryText = recoveryQueries.join(' ').toLocaleLowerCase('tr-TR');

        expect(queryText).toContain('ise iade');
        expect(queryText).toContain('performans dusuklugu');
        expect(recoveryQueries.some((query) => {
            const normalized = query.toLocaleLowerCase('tr-TR');
            return normalized.includes('ise iade')
                && normalized.includes('performans dusuklugu')
            && !normalized.includes('savunma alinmadan fesih');
        })).toBe(true);
    }, 15000);

    it('adds UTF-8 Turkish orthography variants for ASCII long-text query terms', async () => {
        vi.stubEnv('LEGAL_MANUAL_RECALL_ENABLED', '0');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const rawText = [
            'Davaci isci, performans dusuklugu gerekcesiyle is sozlesmesinin feshedildigini ve feshin gecersiz oldugunu ileri surmektedir.',
            'Aranan emsal, ise iade davalarinda performans dusuklugu ve savunma alinmadan fesih konularini birlikte degerlendirmelidir.',
        ].join(' ');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'is_hukuku',
            rawText,
            querySeedText: __testables.compactSimpleLegalQuery(rawText),
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [],
            phaseTwoQueries: [],
            queryVariants: [],
        });
        const queryText = retrievalQueries.join(' ');

        expect(queryText).toContain('performans düşüklüğü');
        expect(queryText).toContain('işe iade');
    }, 15000);

    it('puts canonical invalid-fesih core query before evidence-heavy long-text clauses', async () => {
        vi.stubEnv('LEGAL_MANUAL_RECALL_ENABLED', '0');
        vi.stubEnv('LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT', '8');
        vi.resetModules();
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const rawText = [
            'Davaci isci performans dusuklugu gerekcesiyle is sozlesmesinin feshedildigini, ancak feshin gecersiz oldugunu ileri surmektedir.',
            'Davaci savunmasi alinmadan fesih yapildigini ve hedeflerin objektif belirlenmedigini belirtmektedir.',
            'Aranan emsal ise iade davalarinda performans dusuklugu ve savunma alinmadan fesih konularini birlikte degerlendirmelidir.',
        ].join(' ');

        const retrievalQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'is_hukuku',
            rawText,
            querySeedText: 'Uzun ise iade performans feshi',
            packet: { queryMode: 'long_fact' },
            phaseOneQueries: [
                '"savunma alinmadan fesih"+"performans dusuklugu"+"ise iade"',
            ],
            phaseTwoQueries: [],
            queryVariants: [],
        });

        expect(retrievalQueries[0]).toBe('"geçersiz fesih"+"performans"+"işe iade"');
        expect(retrievalQueries.findIndex((query) => query.includes('gecersiz fesih')))
            .toBeLessThan(retrievalQueries.findIndex((query) => query.includes('savunma alinmadan fesih')));
    }, 15000);

    it('feeds query profile must concepts into document rerank signals', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const signals = await __testables.buildDocumentRerankSignals({
            primaryDomain: 'vergi',
            rawText: 'Sahte fatura nedeniyle KDV indirimi reddi ve vergi ziyai tartisiliyor',
            querySeedText: 'sahte fatura KDV indirimi vergi ziyai',
            packet: { caseType: 'vergi_kdv_sahte_fatura' },
            agentBundle: { analysis: {}, queryPlan: {} },
        });

        const haystack = [
            ...signals.queryCorePhraseSignals,
            ...signals.substantiveSignals,
            ...signals.factPatternSignals,
            ...signals.mustSignals,
        ].join(' ').toLocaleLowerCase('tr-TR');
        const mustHaystack = signals.mustSignals.join(' ').toLocaleLowerCase('tr-TR');

        expect(haystack).toContain('sahte fatura');
        expect(haystack).toContain('kdv indirimi');
        expect(haystack).toContain('ziyai');
        expect(mustHaystack).toContain('sahte fatura');
        expect(mustHaystack).toContain('kdv indirimi');
        expect(mustHaystack).toContain('ziyai');
    });

    it('scores evidence-rich spans as a first-class rerank signal', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const weak = __testables.computeEvidenceSpanScore({
            contentMatchedQueryCore: ['genel kurul'],
            matchedRequiredConcepts: ['genel kurul'],
            contentMatchedEvidence: [],
            contentMatchedFactPattern: [],
        });
        const strong = __testables.computeEvidenceSpanScore({
            contentMatchedQueryCore: ['genel kurul karari iptali'],
            matchedMustConcepts: ['ttk 445', 'ttk 446', 'cagri usulsuzlugu', 'pay sahipligi'],
            matchedRequiredConcepts: ['genel kurul karari iptali', 'cagri usulsuzlugu'],
            contentMatchedSubstantive: ['anonim sirket', 'iptal davasi'],
            contentMatchedEvidence: ['cagri usulsuzlugu', 'pay sahipligi'],
            contentMatchedFactPattern: ['genel kurul karari iptali', 'pay sahipligi'],
        });

        expect(strong).toBeGreaterThan(weak + 80);
    });

    it('caps repetitive evidence span counts so fresher matching decisions can rank higher', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const repeatedOld = __testables.computeEvidenceSpanScore({
            kararTarihiStr: '31.05.2013',
            contentMatchedQueryCore: Array.from({ length: 20 }, (_, index) => `core ${index}`),
            matchedMustConcepts: ['ise iade', 'gecersiz fesih', 'performans'],
            matchedRequiredConcepts: ['ise iade', 'performans'],
            contentMatchedSubstantive: ['ise iade', 'performans dusuklugu'],
            contentMatchedFactPattern: Array.from({ length: 12 }, (_, index) => `fact ${index}`),
        });
        const focusedRecent = __testables.computeEvidenceSpanScore({
            kararTarihiStr: '16.06.2022',
            contentMatchedQueryCore: Array.from({ length: 18 }, (_, index) => `core ${index}`),
            matchedMustConcepts: ['ise iade', 'gecersiz fesih', 'performans'],
            matchedRequiredConcepts: ['ise iade', 'performans'],
            contentMatchedSubstantive: ['ise iade', 'performans dusuklugu'],
            contentMatchedFactPattern: Array.from({ length: 10 }, (_, index) => `fact ${index}`),
        });

        expect(focusedRecent).toBeGreaterThan(repeatedOld);
    });

    it('covers every profile must concept across query families for known partial benchmark cases', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const { buildLegalQueryProfile } = await import('../lib/legal/legal-query-profiles.js');
        const cases = [
            { primaryDomain: 'is_hukuku', rawText: 'Is kazasi, meslek hastaligi, SGK rucu alacagi ve kusur orani' },
            { primaryDomain: 'borclar', rawText: 'Ihtiyac nedeniyle tahliye, kiralananin tahliyesi, TBK 350, gercek samimi zorunlu ihtiyac' },
            { primaryDomain: 'borclar', rawText: 'Arsa payi karsiligi insaat, yuklenici temerrudu, eksik ifa, ayipli is ve gecikme tazminati' },
            { primaryDomain: 'tuketici', rawText: 'Ayipli mal, 6502, secimlik haklar, bedel iadesi ve ucretsiz onarim' },
            { primaryDomain: 'ticaret', rawText: 'Tescilli marka, e-ticaret satisi, internet satisi, logo benzerligi ve karistirilma ihtimali' },
            { primaryDomain: 'ticaret', rawText: 'Anonim sirket genel kurul karari iptali, TTK 445, TTK 446, cagri usulsuzlugu, pay sahipligi' },
            { primaryDomain: 'ticaret', rawText: 'Konkordato komiseri, I I K 285, muhlet karari, alacaklilar kurulu ve tasdik sartlari' },
            { primaryDomain: 'idare', rawText: 'Imar plani iptali, yikim karari, yapi ruhsati ve kazanilmis hak' },
            { primaryDomain: 'vergi', rawText: 'Sahte fatura, KDV indirimi, vergi inceleme raporu ve vergi ziyai' },
            { primaryDomain: 'vergi', rawText: "Muhteviyati itibariyla yaniltici belge, re'sen tarhiyat ve ispat yuku" },
            { primaryDomain: 'vergi', rawText: 'Gumruk kiymeti, royalti odemesi, lisans, ithalat vergileri ve 4458' },
        ];

        for (const item of cases) {
            const profile = buildLegalQueryProfile(item);
            const queries = __testables.buildUnifiedRetrievalQueries({
                primaryDomain: item.primaryDomain,
                rawText: item.rawText,
                querySeedText: item.rawText,
                packet: null,
                phaseOneQueries: [],
                phaseTwoQueries: [],
                queryVariants: [],
            });
            const haystack = queries.join(' ').toLocaleLowerCase('tr-TR');
            const coveredConcepts = profile.mustConcepts.filter((concept) => {
                const normalized = String(concept).toLocaleLowerCase('tr-TR');
                if (haystack.includes(normalized)) return true;
                return normalized
                    .split(/\s+/)
                    .filter((token) => token.length > 3 || /\d/.test(token))
                    .some((token) => haystack.includes(token));
            });

            expect(profile.id).toBeTruthy();
            expect(profile.diagnostics?.manualProfile).toBe(false);
            expect(queries.length).toBeGreaterThanOrEqual(4);
            expect(coveredConcepts.length).toBeGreaterThanOrEqual(Math.min(3, profile.mustConcepts.length));
        }
    });

    it('passes selected party role into criminal drug retrieval query profiles', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = [
            'TCK 188 uyusturucu madde ticareti',
            'metamfetamin sentetik kannabinoid',
            'fiziki takip paketleme materyali tanik beyanlari',
            'TCK 43 zincirleme suc uygulanmistir',
        ].join(' ');

        const defenseQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: { queryMode: 'long_fact', caseType: 'ceza_uyusturucu_ticaret' },
            userRole: 'Sanik',
        }).join(' ').toLocaleLowerCase('tr-TR');

        expect(defenseQueries).toContain('beraat');
        expect(defenseQueries).toContain('supheden sanik yararlanir');
        expect(defenseQueries).not.toContain('mahkumiyet onama');

        const claimantQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: { queryMode: 'long_fact', caseType: 'ceza_uyusturucu_ticaret' },
            userRole: 'Musteki',
        }).join(' ').toLocaleLowerCase('tr-TR');

        expect(claimantQueries).toContain('mahkumiyet');
        expect(claimantQueries).toContain('zincirleme');
        expect(claimantQueries).not.toContain('supheden sanik yararlanir');
    });

    it('does not turn a bare precedent command into Bedesten query text', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const queries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText: 'sanik lehine emsal karar ara',
            querySeedText: 'sanik lehine emsal karar ara',
            packet: null,
            userRole: 'Sanik',
        }).join(' ').toLocaleLowerCase('tr-TR');

        expect(queries).not.toContain('sanik lehine emsal');
        expect(queries).not.toContain('emsal karar ara');
        expect(queries).not.toContain('arama talebi');
    });

    it('prioritizes packet support concepts before generic defense recall in long document searches', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = [
            'Volkan Polat dosyasinda TCK 188/3 ve TCK 43/1 uyarinca uyusturucu madde ticareti mahkumiyeti vardir.',
            'Zincirleme suc uygulamasi hatalidir; sahislar sanigin evinden birlikte cikmistir ve tek eylem savunmasi vardir.',
            'Sanigin kullanici oldugu, ele gecen miktarin kisisel kullanim sinirinda olup olmadigi ve Adli Tip raporu alinmadan eksik inceleme yapildigi ileri surulmektedir.',
            'TCK 188 TCK 191 ayrimi, ticaret kastinin ispatlanamamasi ve celiskili tanik beyanlari tartisilmaktadir.',
        ].join(' ');

        const queries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: {
                queryMode: 'long_fact',
                caseType: 'ceza_uyusturucu_ticaret',
                requiredConcepts: ['TCK 188', 'TCK 191', 'uyusturucu madde ticareti'],
                supportConcepts: ['TCK 43 zincirleme suc', 'tek eylem', 'eksik inceleme', 'Adli Tip raporu'],
            },
            userRole: 'Sanik',
        });
        const firstQueries = queries.slice(0, 6).join(' ').toLocaleLowerCase('tr-TR');

        expect(firstQueries).toContain('uyusturucu madde ticareti');
        expect(firstQueries).toContain('zincirleme suc');
        expect(firstQueries).toContain('tck 43');
        expect(firstQueries).toContain('adli tip');
        expect(firstQueries).toContain('eksik inceleme');
        expect(firstQueries).toContain('tck 191');
    });

    it('does not add TCK 43 recall for claimant-side criminal drug searches unless the fact text contains it', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = [
            'TCK 188 uyusturucu madde ticareti',
            'metamfetamin sentetik kannabinoid',
            'fiziki takip paketleme materyali tanik beyanlari',
        ].join(' ');

        const queries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: { queryMode: 'long_fact', caseType: 'ceza_uyusturucu_ticaret' },
            userRole: 'Musteki',
        }).join(' ').toLocaleLowerCase('tr-TR');

        expect(queries).toContain('mahkumiyet');
        expect(queries).not.toContain('zincirleme suc');
        expect(queries).not.toContain('tck 43');
        expect(queries).not.toContain('birden fazla satis');
    });

    it('filters negated background topics from long-text retrieval queries', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const ticaretQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ticaret',
            rawText: [
                'Anonim sirket genel kurul kararinin iptali, TTK 445, TTK 446, pay sahipligi ve cagri usulsuzlugu tartisiliyor.',
                'Arama marka kararlarini degil, anonim sirket genel kurul iptali kararlarini bulmalidir.',
            ].join(' '),
            packet: { queryMode: 'long_fact' },
            queryVariants: ['marka hakki iltibas genel kurul karari iptali', 'birden fazla kisiye'],
        });
        const aileQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'aile',
            rawText: [
                '6284 sayili Kanun kapsaminda uzaklastirma, ortak konut ve zorlama hapsi kararlari araniyor.',
                'Arama bosanma nafaka velayet kararlarini degil, 6284 tedbir kararlarini oncelemelidir.',
            ].join(' '),
            packet: { queryMode: 'long_fact' },
        });

        expect(ticaretQueries.join(' ')).toContain('genel kurul');
        expect(ticaretQueries.join(' ')).not.toContain('marka');
        expect(ticaretQueries.join(' ')).not.toContain('birden fazla kisiye');
        expect(aileQueries.join(' ')).toContain('6284');
        expect(aileQueries.join(' ')).toContain('ortak konut');
        expect(aileQueries.join(' ')).not.toContain('bosanma');
        expect(aileQueries.join(' ')).not.toContain('nafaka');
        expect(aileQueries.join(' ')).not.toContain('velayet');
    });

    it('matches legal concept aliases in document scoring', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const score = __testables.scoreDocumentAgainstSignals({
            documentText: 'Anonim sirket genel kurulunda davaci pay sahibi olarak usulsuz cagri nedeniyle iptal istemistir.',
            signals: {
                mustSignals: ['pay sahipligi', 'cagri usulsuzlugu'],
                queryCorePhraseSignals: ['pay sahipligi', 'cagri usulsuzlugu'],
                queryCoreTokenSignals: [],
                phraseSignals: [],
                substantiveSignals: [],
                evidenceSignals: [],
                factPatternSignals: [],
                contrastSignals: [],
                negativeSignals: [],
            },
        });

        expect(score.mustHits).toEqual(expect.arrayContaining(['pay sahipligi', 'cagri usulsuzlugu']));
        expect(score.queryCorePhraseHits).toEqual(expect.arrayContaining(['pay sahipligi', 'cagri usulsuzlugu']));
    }, 15000);

    it('matches inflected legal concepts without a manual alias table', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const score = __testables.scoreDocumentAgainstSignals({
            documentText: [
                'Satis bedelinin iadesi istemi kabul edilmistir.',
                'Eksik ifasi ve teslimdeki gecikmesi nedeniyle tazminat kosullari tartisilmistir.',
            ].join(' '),
            signals: {
                mustSignals: ['bedel iadesi', 'eksik ifa', 'gecikme tazminati'],
                queryCorePhraseSignals: ['bedel iadesi', 'eksik ifa', 'gecikme tazminati'],
                queryCoreTokenSignals: [],
                phraseSignals: [],
                substantiveSignals: [],
                evidenceSignals: [],
                factPatternSignals: [],
                contrastSignals: [],
                negativeSignals: [],
            },
        });

        expect(score.mustHits).toEqual(expect.arrayContaining(['bedel iadesi', 'eksik ifa', 'gecikme tazminati']));
        expect(score.mustHits).toHaveLength(3);
    }, 15000);

    it('does not treat unrelated partial token overlap as a concept match', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const score = __testables.scoreDocumentAgainstSignals({
            documentText: [
                'Arac satisindan dogan uyusmazlikta sadece kullanici hatasi savunmasi incelenmistir.',
            ].join(' '),
            signals: {
                mustSignals: ['ayipli arac', 'bedel iadesi'],
                queryCorePhraseSignals: ['ayipli arac', 'bedel iadesi'],
                queryCoreTokenSignals: [],
                phraseSignals: [],
                substantiveSignals: [],
                evidenceSignals: [],
                factPatternSignals: [],
                contrastSignals: [],
                negativeSignals: [],
            },
        });

        expect(score.mustHits).toEqual([]);
    }, 15000);

    it('filters same-domain decisions that miss the semantic query core after full-text reranking', async () => {
        vi.stubEnv('LEGAL_AGENT_PIPELINE', '0');
        vi.stubEnv('LEGAL_KARAKAZI_HYBRID', '0');
        vi.stubEnv('LEGAL_CONTENT_RERANK_CANDIDATES', '10');

        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'ticaret-procedural',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '11. Hukuk Dairesi',
                        esasNo: '2024/100',
                        kararNo: '2024/200',
                        kararTarihiStr: '10.03.2024',
                    },
                    {
                        documentId: 'ticaret-core',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '11. Hukuk Dairesi',
                        esasNo: '2024/101',
                        kararNo: '2024/201',
                        kararTarihiStr: '11.03.2024',
                    },
                ]),
            ],
            documentTexts: [
                [
                    'Temyiz istemi, kesinlik siniri ve usulden ret degerlendirilmis; ticari dava niteligi tartisilmistir.',
                    'Taraf ehliyeti, harc ve vekalet ucreti hakkinda usuli inceleme yapilmistir.',
                ].join(' '),
                [
                    'Anonim sirket genel kurul kararinin iptali isteminde davacinin pay sahipligi ve dava acma hakki incelenmistir.',
                    'Toplantiya usulsuz cagri yapildigi, cagri eksikligi nedeniyle TTK 445 ve TTK 446 kapsaminda iptal kosullari tartisilmistir.',
                ].join(' '),
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Anonim sirket genel kurul kararinin iptali, pay sahipligi ve cagri usulsuzlugu hakkinda emsal karar ara.',
            filters: { searchArea: 'hukuk' },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'ticaret',
                queryMode: 'long_fact',
                caseType: 'ticaret_genel_kurul_iptal',
                searchSeedText: 'anonim sirket genel kurul iptali pay sahipligi cagri usulsuzlugu',
                requiredConcepts: [
                    'anonim sirket genel kurul iptali',
                    'pay sahipligi',
                    'cagri usulsuzlugu',
                ],
            },
        });

        expect(payload.results.map((item) => item.documentId)).toEqual(['ticaret-core']);
        expect(payload.retrievalDiagnostics.semanticPrecisionGateApplied).toBe(true);
        expect(payload.retrievalDiagnostics.semanticPrecisionRejectedCount).toBeGreaterThanOrEqual(1);
    }, 30000);

    it('keeps a wider pro candidate pool instead of truncating at fifteen decisions', async () => {
        vi.stubEnv('LEGAL_SIMPLE_MAX_CANDIDATES', '35');
        vi.stubEnv('LEGAL_CONTENT_RERANK_CANDIDATES', '20');
        const decisions = Array.from({ length: 20 }, (_, index) => ({
            documentId: `h9-${index + 1}`,
            itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
            birimAdi: '9. Hukuk Dairesi',
            esasNo: `2024/${100 + index}`,
            kararNo: `2024/${200 + index}`,
            kararTarihiStr: '10.03.2024',
        }));
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload(decisions),
            ],
            documentTexts: decisions.map(() =>
                'Fazla mesai, fazla calisma, puantaj kayitlari, bordro ve ispat kosullari birlikte degerlendirilmistir.'
            ),
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Fazla mesai ucreti, puantaj kayitlari ve bordro ihtirazi kayit.',
            filters: { searchArea: 'hukuk' },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'is_hukuku',
                caseType: 'is_hukuku_fazla_mesai',
                searchSeedText: 'fazla mesai puantaj bordro',
                requiredConcepts: ['fazla mesai', 'puantaj', 'bordro'],
            },
        });

        expect(payload.retrievalDiagnostics.totalCandidates).toBeGreaterThan(15);
        expect(payload.retrievalDiagnostics.contentRerankCount).toBeGreaterThan(12);
    }, 15000);

    it('lets metadata scoring choose full-text candidates from the whole candidate pool', async () => {
        vi.stubEnv('LEGAL_SIMPLE_MAX_CANDIDATES', '10');
        vi.stubEnv('LEGAL_CONTENT_RERANK_CANDIDATES', '2');
        const decisions = [
            {
                documentId: 'generic-1',
                itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                birimAdi: '9. Hukuk Dairesi',
                esasNo: '2024/101',
                kararNo: '2024/201',
                kararTarihiStr: '10.01.2024',
                ozet: 'Is sozlesmesi ve usuli temyiz incelemesi yapilmistir.',
            },
            {
                documentId: 'generic-2',
                itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                birimAdi: '9. Hukuk Dairesi',
                esasNo: '2024/102',
                kararNo: '2024/202',
                kararTarihiStr: '11.01.2024',
                ozet: 'Iscilik alacaklari ve fesih bildirimi degerlendirilmistir.',
            },
            {
                documentId: 'coverage-rich',
                itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                birimAdi: '9. Hukuk Dairesi',
                esasNo: '2024/103',
                kararNo: '2024/203',
                kararTarihiStr: '12.01.2024',
                ozet: 'Ise iade, gecersiz fesih ve performans dusuklugu birlikte incelenmistir.',
            },
        ];
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload(decisions),
            ],
            documentTextsById: {
                'generic-1': 'Temyiz istemi ve usulden ret hakkinda karar verilmistir.',
                'generic-2': 'Fesih bildirimi ve iscilik alacagi hakkinda genel inceleme yapilmistir.',
                'coverage-rich': 'Ise iade ve gecersiz fesih baglaminda performans dusuklugu, objektif kriter ve savunma alinmadan fesih tartisilmistir.',
            },
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Ise iade davasinda performans dusuklugu, gecersiz fesih ve savunma alinmadan fesih.',
            filters: { searchArea: 'hukuk', birimAdiCandidates: ['H9'] },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'is_hukuku',
                queryMode: 'long_fact',
                searchSeedText: 'ise iade performans dusuklugu gecersiz fesih',
                requiredConcepts: ['ise iade', 'gecersiz fesih', 'performans dusuklugu'],
                supportConcepts: ['savunma alinmadan fesih', 'objektif kriter'],
            },
        });

        expect(payload.results[0].documentId).toBe('coverage-rich');
        expect(payload.results[0].matchedRequiredConcepts).toEqual(
            expect.arrayContaining(['ise iade', 'gecersiz fesih', 'performans dusuklugu'])
        );
    }, 15000);

    it('supplements low-result pro searches with extra query variants before reranking', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'c10-a',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/10',
                        kararNo: '2024/20',
                        kararTarihiStr: '10.02.2024',
                    },
                ]),
                createSearchPayload([
                    {
                        documentId: 'c10-b',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/11',
                        kararNo: '2024/21',
                        kararTarihiStr: '11.02.2024',
                    },
                    {
                        documentId: 'c10-c',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/12',
                        kararNo: '2024/22',
                        kararTarihiStr: '12.02.2024',
                    },
                    {
                        documentId: 'c10-d',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/13',
                        kararNo: '2024/23',
                        kararTarihiStr: '13.02.2024',
                    },
                    {
                        documentId: 'c10-e',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/14',
                        kararNo: '2024/24',
                        kararTarihiStr: '14.02.2024',
                    },
                ]),
            ],
            documentTexts: [
                'TCK 188 kapsaminda uyusturucu madde ticareti ve saglama unsurlari tartisilmistir.',
                'Sanigin eyleminin uyusturucu madde ticareti sucu yonunden degerlendirilmesi yapilmistir.',
                'Kullanmak icin bulundurma ile TCK 188 ticaret ayrimi delillerle incelenmistir.',
                'TCK 188 kapsaminda ticaret kasti, paketleme ve ele gecirilen miktar degerlendirilmistir.',
                'Uyusturucu madde ticareti sucu yonunden saglama fiili ve ticari baglanti tartisilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Ticareti yapma veya saglama sucunun TCK 188 kapsaminda unsurlari nelerdir?',
            filters: { searchArea: 'auto', birimAdiCandidates: ['C10'] },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                searchSeedText: 'TCK 188 uyusturucu madde ticareti',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188'],
                supportConcepts: ['ticareti yapma', 'saglama', 'kullanmak icin bulundurma'],
                negativeConcepts: ['hukuk dairesi', 'kira', 'alacak'],
            },
        });

        const searchCallCount = fetchMock.mock.calls.filter(([url]) =>
            String(url).includes('searchDocuments')
        ).length;

        expect(payload.retrievalDiagnostics.queryVariants).toEqual(
            expect.arrayContaining([
                expect.stringContaining('tck 188'),
            ])
        );
        expect(payload.retrievalDiagnostics.agentDomain).toBe('ceza');
        expect(String(payload.retrievalDiagnostics.embeddingQuery || '').toLocaleLowerCase('tr-TR')).toContain('tck 188');
        expect(searchCallCount).toBeGreaterThan(1);
        expect(payload.retrievalDiagnostics.totalCandidates).toBeGreaterThanOrEqual(5);
        expect(payload.results.length).toBeGreaterThanOrEqual(5);
        expect(payload.results[0].daire).toBe('10. Ceza Dairesi');
    }, 15000);

    it('keeps explicit TCK 188 trade decisions above TCK 191 possession decisions', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'c191-top',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/100',
                        kararNo: '2024/200',
                        kararTarihiStr: '10.01.2024',
                    },
                    {
                        documentId: 'c188-right',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/101',
                        kararNo: '2024/201',
                        kararTarihiStr: '11.01.2024',
                    },
                ]),
            ],
            documentTexts: [
                'Sanik hakkinda TCK 191 kapsaminda kullanmak icin uyusturucu madde bulundurma sucu nedeniyle kisisel kullanim siniri tartisilmistir.',
                'Sanik hakkinda TCK 188 kapsaminda uyusturucu madde ticareti yapma sucu, ticaret kasti ve paketleme delilleriyle birlikte degerlendirilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Ticareti yapma veya saglama sucunun TCK 188 kapsamindaki unsurlari nelerdir?',
            filters: { searchArea: 'auto', birimAdiCandidates: ['C10'] },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                searchSeedText: 'TCK 188 uyusturucu madde ticareti',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188'],
                supportConcepts: ['ticaret kasti', 'paketleme'],
                negativeConcepts: ['kira', 'alacak'],
            },
        });

        expect(payload.results).toHaveLength(1);
        expect(payload.results[0].documentId).toBe('c188-right');
        expect(payload.results[0].matchedRequiredConcepts).toEqual(
            expect.arrayContaining(['tck 188', 'uyusturucu madde ticareti'])
        );
        expect(payload.results.map((result) => result.documentId)).not.toContain('c191-top');
    });

    it('does not relax ceza searches back to hukuk chamber decisions when all candidates are cross-domain', async () => {
        vi.stubEnv('LEGAL_AGENT_PIPELINE', '0');
        vi.stubEnv('LEGAL_KARAKAZI_HYBRID', '0');

        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'hukuk-cross-domain',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '3. Hukuk Dairesi',
                        esasNo: '2024/300',
                        kararNo: '2024/400',
                        kararTarihiStr: '12.02.2024',
                    },
                ]),
            ],
            documentTexts: [
                'Kira sozlesmesi, temerrut ve tahliye kosullari borclar hukuku kapsaminda incelenmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'TCK 188 uyusturucu madde ticareti, TCK 191 kullanmak icin bulundurma ve ticaret kasti ayrimi.',
            filters: { searchArea: 'auto' },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                queryMode: 'long_fact',
                searchSeedText: 'tck 188 uyusturucu madde ticareti tck 191 ticaret kasti',
                requiredConcepts: ['TCK 188', 'uyusturucu madde ticareti', 'ticaret kasti'],
            },
        });

        expect(payload.results).toHaveLength(0);
        expect(payload.retrievalDiagnostics.compatibilityFilterApplied).toBe(true);
        expect(payload.retrievalDiagnostics.relaxedCompatibilityFallbackUsed).toBe(false);
        expect(payload.retrievalDiagnostics.rejectionReasons).toContain('no_candidates');
    }, 15000);

    it('builds possession-defense ceza variants from ticari kast not proved wording', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const variants = __testables.buildCezaFocusedVariants({
            querySeedText: 'evde bulunan cesitli uyusturucu maddelerin ve evden cikan kullanici taniklarin beyanlari',
            rawText: 'Evde bulunan cesitli uyusturucu maddelerin ve evden cikan kullanici taniklarin beyanlarinin ticari kastin ispatina yeterli olmadigi, eylemin kullanma sucu kapsaminda kaldigina iliskin Yargitay karari.',
        }).join(' ');

        expect(variants).toContain('kullanmak');
        expect(variants).toContain('bulundurma');
        expect(variants).toContain('ticaret kastinin ispatlanamamasi');
        expect(variants).toContain('delil yetersizligi');
        expect(variants).toContain('supheden sanik yararlanir');
    });

    it('does not turn TCK 188 trade evidence facts into TCK 191 possession-defense lead queries', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = 'Uyusturucu madde ticareti, fiziki takip, hassas terazi, kullanici tanik beyani.';
        const pollutedSeed = 'TCK 188 uyusturucu madde ticareti kullanmak icin bulundurma kisisel kullanim siniri';

        const focused = __testables.buildCezaFocusedVariants({
            querySeedText: pollutedSeed,
            rawText,
        }).slice(0, 6).join(' ');
        const unified = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: pollutedSeed,
            packet: {
                primaryDomain: 'ceza',
                queryMode: 'long_fact',
                caseType: 'ceza_uyusturucu_ticaret',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188'],
                supportConcepts: [
                    'fiziki takip',
                    'hassas terazi',
                    'kullanici tanik beyani',
                    'kullanmak icin bulundurma',
                    'kisisel kullanim siniri',
                ],
            },
        }).slice(0, 6).join(' ');

        expect(focused).toContain('188');
        expect(focused).toContain('ticaret');
        expect(focused).not.toContain('tck 191');
        expect(focused).not.toContain('kullanmak icin bulundurma');
        expect(unified).toContain('uyusturucu madde ticareti');
        expect(unified).toContain('fiziki takip');
        expect(unified).not.toContain('tck 191');
    });

    it('keeps package and seized-amount facts in generic TCK 188 longform queries', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = 'TCK 188 kapsaminda uyusturucu satisi, paketleme, ele gecirilen madde miktari.';

        const queries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: {
                primaryDomain: 'ceza',
                caseType: 'ceza_uyusturucu_ticaret',
                queryMode: 'long_fact',
                requiredConcepts: ['TCK 188', 'uyusturucu madde ticareti'],
            },
        }).join(' ');

        expect(queries).toContain('paketleme');
        expect(queries).toContain('ele gecirilen miktar');
        expect(queries).toContain('uyusturucu satisi');
        expect(queries).not.toContain('tck 191');
    });

    it('uses target birim metadata for ranking without inventing a selected birim', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const selectedWithoutTargetMatch = __testables.selectBirimCodeFromResults({
            results: [{ daire: '12. Ceza Dairesi', title: '12. Ceza Dairesi 2022/1 E.' }],
            targetBirimCodes: ['C10'],
            primaryTargetBirimCodes: ['C10'],
            fallbackToTarget: false,
        });

        const selectedWithTargetMatch = __testables.selectBirimCodeFromResults({
            results: [
                { daire: '12. Ceza Dairesi', title: '12. Ceza Dairesi 2022/1 E.' },
                { daire: '10. Ceza Dairesi', title: '10. Ceza Dairesi 2025/1 E.' },
            ],
            targetBirimCodes: ['C10'],
            primaryTargetBirimCodes: ['C10'],
            fallbackToTarget: false,
        });

        expect(selectedWithoutTargetMatch).toBe('C12');
        expect(selectedWithTargetMatch).toBe('C10');
    });

    it('maps legacy civil chamber hits to canonical target birim metadata when the domain context matches', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const laborLegacy = __testables.selectBirimCodeFromResults({
            results: [{ daire: '22. Hukuk Dairesi', title: 'Fazla calisma 270 saat uyusmazligi' }],
            targetBirimCodes: ['H9'],
            primaryTargetBirimCodes: ['H9'],
            fallbackToTarget: false,
            primaryDomain: 'is_hukuku',
            subdomain: 'is_hukuku_fazla_calisma_270_saat',
        });
        const constructionLegacy = __testables.selectBirimCodeFromResults({
            results: [{ daire: '15. Hukuk Dairesi', title: 'Arsa payi karsiligi insaat sozlesmesi' }],
            targetBirimCodes: ['H6', 'H15', 'H23'],
            primaryTargetBirimCodes: ['H6'],
            fallbackToTarget: false,
            primaryDomain: 'borclar',
            subdomain: 'borclar_arsa_payi_karsiligi_insaat',
        });
        const familyProtectionLegacy = __testables.selectBirimCodeFromResults({
            results: [{ daire: '20. Hukuk Dairesi', title: '6284 zorlama hapsi ve tedbir ihlali' }],
            targetBirimCodes: ['H2'],
            primaryTargetBirimCodes: ['H2'],
            fallbackToTarget: false,
            primaryDomain: 'aile',
            subdomain: 'aile_6284',
        });

        expect(laborLegacy).toBe('H9');
        expect(constructionLegacy).toBe('H6');
        expect(familyProtectionLegacy).toBe('H2');
    });

    it('does not let generic ceza evidence recall add facts absent from the raw query', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = 'TCK 188 kapsaminda uyusturucu satisi, paketleme, ele gecirilen madde miktari.';

        const leadQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: null,
        }).slice(0, 5).join(' ');

        expect(leadQueries).toContain('paketleme');
        expect(leadQueries).toContain('ele gecirilen miktar');
        expect(leadQueries).not.toContain('hassas terazi');
        expect(leadQueries).not.toContain('fiziki takip');
    });

    it('repairs mojibake Turkish legal facts before building ceza queries', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = `Uyu${'\u00c5\u0178'}turucu madde ticareti, fiziki takip, hassas terazi, kullan${'\u00c4\u00b1'}c${'\u00c4\u00b1'} tan${'\u00c4\u00b1'}k beyan${'\u00c4\u00b1'}`;

        const queries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: {
                primaryDomain: 'ceza',
                caseType: 'ceza_uyusturucu_ticaret',
                queryMode: 'long_fact',
            },
        }).slice(0, 3).join(' ');

        expect(queries).toContain('uyusturucu madde ticareti');
        expect(queries).toContain('fiziki takip');
        expect(queries).toContain('hassas terazi');
        expect(queries).toContain('kullanici tanik beyani');
    });

    it('puts concrete short ceza evidence before generic profile recall', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');
        const rawText = 'Uyusturucu madde ticareti, fiziki takip, hassas terazi, kullanici tanik beyani';

        const leadQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText,
            querySeedText: rawText,
            packet: null,
        }).slice(0, 4).join(' ');

        expect(leadQueries).toContain('uyusturucu madde ticareti');
        expect(leadQueries).toContain('fiziki takip');
        expect(leadQueries).toContain('hassas terazi');
        expect(leadQueries).not.toContain('paketleme');
    });

    it('filters cross-domain terms from final retrieval query text', async () => {
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        const cezaQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'ceza',
            rawText: 'TCK 188 uyusturucu madde ticareti, fiziki takip, hassas terazi ve ticaret kasti.',
            querySeedText: 'TCK 188 uyusturucu madde ticareti',
            packet: {
                primaryDomain: 'ceza',
                queryMode: 'long_fact',
                requiredConcepts: ['TCK 188', 'uyusturucu madde ticareti'],
                supportConcepts: ['ticaret kasti', 'ise iade'],
            },
        }).join(' ').toLocaleLowerCase('tr-TR');

        const aileQueries = __testables.buildUnifiedRetrievalQueries({
            primaryDomain: 'aile',
            rawText: '6284 sayili Kanun kapsaminda uzaklastirma tedbiri, ortak konut ve tedbir ihlali.',
            querySeedText: '6284 sayili kanun koruyucu tedbir raporu ceza dairesi',
            packet: {
                primaryDomain: 'aile',
                queryMode: 'long_fact',
                requiredConcepts: ['6284 sayili kanun', 'koruyucu tedbir'],
                supportConcepts: ['uzaklastirma', 'raporu ceza dairesi'],
            },
        }).join(' ').toLocaleLowerCase('tr-TR');

        expect(cezaQueries).toContain('uyusturucu madde ticareti');
        expect(cezaQueries).not.toContain('ise iade');
        expect(aileQueries).toContain('6284');
        expect(aileQueries).not.toContain('ceza dairesi');
    });

    it('prioritizes defense-favorable TCK 188/191 searches and marks counter precedents separately', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'lehe-191',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/501',
                        kararNo: '2024/601',
                        kararTarihiStr: '15.06.2024',
                    },
                    {
                        documentId: 'aleyhe-188',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '8. Ceza Dairesi',
                        esasNo: '2024/1882',
                        kararNo: '2024/5527',
                        kararTarihiStr: '01.07.2024',
                    },
                ]),
            ],
            documentTexts: [
                'Sanigin uyusturucu madde ticareti yaptigina dair kesin ve somut delil bulunmadigi, ticaret kastinin ispatlanamadigi, kullanici tanik beyanlarinin celiskili oldugu, eylemin TCK 191 kapsaminda kullanmak icin uyusturucu madde bulundurma sucu oldugu ve supheden sanik yararlanir ilkesi geregi mahkumiyet hukmunun bozulmasina karar verilmistir.',
                'Sanigin evinde ve uzerinde paketlenmis uyusturucu maddeler, hassas terazi, paketleme materyali ve kullanici tanik beyani birlikte degerlendirilmis; uyusturucu madde ticareti sucu sabit gorulerek mahkumiyet hukmunun onanmasina karar verilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Sanigin evinde bulunan uyusturucu maddeler, kullanici tanik beyanlari ve paketleme materyallerine ragmen ticaret kastinin ispatlanamadigi, TCK 188 yerine TCK 191 kullanmak icin bulundurma uygulanmasi gerektigi, delil yetersizligi ve supheden sanik yararlanir ilkesi.',
            filters: { searchArea: 'auto', birimAdiCandidates: ['C10', 'C8'] },
            searchMode: 'pro',
            userRole: 'sanik',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                searchSeedText: 'uyusturucu ticareti tck 188 tck 191 ayrimi ticaret kastinin ispatlanamamasi',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188', 'TCK 191'],
                supportConcepts: ['ticaret kastinin ispatlanamamasi', 'delil yetersizligi', 'supheden sanik yararlanir'],
                evidenceConcepts: ['kullanici tanik beyani', 'paketleme materyali'],
            },
        });

        const searchPhrases = fetchMock.mock.calls
            .filter(([url]) => String(url).includes('searchDocuments'))
            .map(([, options]) => JSON.parse(String(options?.body || '{}'))?.data?.phrase)
            .filter(Boolean);

        expect(searchPhrases[0]).toContain('uyusturucu madde ticareti');
        expect(searchPhrases[0]).toContain('tck 188');
        expect(searchPhrases[0]).toContain('tck 191');
        expect(searchPhrases.slice(0, 5).join(' ')).toContain('ticaret kastinin ispatlanamamasi');
        expect(searchPhrases.slice(0, 5).join(' ')).toContain('delil yetersizligi');
        expect(payload.retrievalDiagnostics.queryVariants).toEqual(
            expect.arrayContaining([
                expect.stringContaining('ticaret kastinin ispatlanamamasi'),
                expect.stringContaining('delil yetersizligi'),
            ])
        );
        expect(payload.results[0].documentId).toBe('lehe-191');
        expect(payload.results[0].precedentDirection).toBe('lehe');
        expect(payload.results[0].favorableApplicabilityScore).toBeGreaterThanOrEqual(60);
        expect(payload.results[1].documentId).toBe('aleyhe-188');
        expect(payload.results[1].precedentDirection).toBe('aleyhe');
        expect(payload.results[1].resultUse).toBe('counter_precedent');
    }, 30000);

    it('filters procedural-only TCK 191 decisions from TCK 188 drug trade defense results', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'lehe-188-191',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/701',
                        kararNo: '2024/801',
                        kararTarihiStr: '20.06.2024',
                    },
                    {
                        documentId: 'tck191-kdae',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '8. Ceza Dairesi',
                        esasNo: '2024/14599',
                        kararNo: '2025/4449',
                        kararTarihiStr: '02.06.2025',
                    },
                    {
                        documentId: 'tck191-identity',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '20. Ceza Dairesi',
                        esasNo: '2015/4526',
                        kararNo: '2015/5377',
                        kararTarihiStr: '24.12.2015',
                    },
                    {
                        documentId: 'aleyhe-188-core',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '8. Ceza Dairesi',
                        esasNo: '2024/1882',
                        kararNo: '2024/5527',
                        kararTarihiStr: '01.07.2024',
                    },
                ]),
            ],
            documentTexts: [
                'Sanigin uyusturucu madde ticareti yaptigina dair kesin ve somut delil bulunmadigi, ticaret kastinin ispatlanamadigi, kullanici tanik beyanlarinin celiskili oldugu, eylemin TCK 188 degil TCK 191 kapsaminda kullanmak icin uyusturucu madde bulundurma olarak kabul edilmesi gerektigi belirtilerek mahkumiyet hukmunun bozulmasina karar verilmistir.',
                'Hukumlu hakkinda kullanmak icin uyusturucu madde bulundurma sucu TCK 191/1 kapsaminda mahkumiyet kurulmustur. Kamu davasinin acilmasinin ertelenmesi, denetimli serbestlik tedbiri, TCK 191/5 ve 191/6, CMK 223/8, durma karari ve sorusturma dosyalarinin birlestirilmesi gerektigi tartisilmistir. Kanun yararina bozma istemi kabul edilmistir.',
                'Kullanmak icin uyusturucu madde bulundurma sucunda baskasina ait kimlik bilgilerinin kullanilmasi, yargilamanin yenilenmesi, CMK 225, CMK 170, kimlik bilgilerinin duzeltilmesi ve kamu davasi acilip acilmadigi tartisilmistir. Hukum bozulmustur.',
                'Sanigin evinde ve uzerinde paketlenmis uyusturucu maddeler, hassas terazi, paketleme materyali ve kullanici tanik beyani birlikte degerlendirilmis; TCK 188 uyusturucu madde ticareti sucu sabit gorulerek mahkumiyet hukmunun onanmasina karar verilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'sanigin evinde bulunan uyusturucu madde cesitliligi ve kullanici taniklardan ele gecen maddelerle uyumlu paketleme materyali',
            filters: { searchArea: 'auto', birimAdiCandidates: ['C10', 'C8', 'C20'] },
            searchMode: 'pro',
            userRole: 'sanik',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                searchSeedText: 'uyusturucu ticareti tck 188 tck 191 ayrimi ticaret kastinin ispati',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188', 'TCK 191'],
                supportConcepts: ['ticaret kastinin ispatlanamamasi', 'kisisel kullanim', 'delil yetersizligi'],
                evidenceConcepts: ['kullanici tanik beyani', 'paketleme materyali'],
            },
        });

        const ids = payload.results.map((result) => result.documentId);
        expect(ids).toContain('lehe-188-191');
        expect(ids).toContain('aleyhe-188-core');
        expect(ids).not.toContain('tck191-kdae');
        expect(ids).not.toContain('tck191-identity');
        expect(payload.retrievalDiagnostics.defenseResultGateApplied).toBe(true);
        expect(payload.retrievalDiagnostics.defenseResultGateRejectedCount).toBeGreaterThanOrEqual(2);
    }, 15000);

    it('keeps metadata-only ceza drug candidates instead of zeroing results before content verification', async () => {
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'metadata-c8',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '8. Ceza Dairesi',
                        esasNo: '2024/1882',
                        kararNo: '2024/5527',
                        kararTarihiStr: '01.07.2024',
                    },
                ]),
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'TCK 188 kapsaminda uyusturucu madde ticareti ile TCK 191 kullanmak icin bulundurma ayrimi tartisiliyor.',
            filters: { searchArea: 'ceza' },
            searchMode: 'auto',
            userRole: 'sanik',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                searchSeedText: 'uyusturucu madde ticareti tck 188 tck 191 ayrimi',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188', 'TCK 191'],
                supportConcepts: ['ticaret kastinin ispatlanamamasi', 'delil yetersizligi'],
            },
        });

        expect(payload.results).toHaveLength(1);
        expect(payload.results[0].documentId).toBe('metadata-c8');
        expect(payload.results[0].defenseResultGateReason).toBe('metadata_insufficient_soft_gate');
        expect(payload.retrievalDiagnostics.defenseResultGateApplied).toBe(true);
        expect(payload.retrievalDiagnostics.defenseResultGateRejectedCount).toBe(0);
    }, 15000);

    it('uses the agentic embedding query for explicit TCK 188 searches', async () => {
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'c188-embed',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '10. Ceza Dairesi',
                        esasNo: '2024/301',
                        kararNo: '2024/401',
                        kararTarihiStr: '15.01.2024',
                    },
                ]),
            ],
            documentTexts: [
                'Sanigin eylemi TCK 188 kapsaminda uyusturucu madde ticareti, ticaret kasti ve saglama olgulari ile birlikte degerlendirilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const embeddingModule = await import('../lib/legal/embeddingReranker.js');
        vi.mocked(embeddingModule.isEmbeddingRerankEnabled).mockReturnValue(true);
        vi.mocked(embeddingModule.getEmbedding).mockResolvedValue([0.12, 0.34]);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Ticareti yapma veya saglama sucunun TCK 188 kapsamindaki unsurlari nelerdir?',
            filters: { searchArea: 'auto', birimAdiCandidates: ['C10'] },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'ceza',
                searchSeedText: 'TCK 188 uyusturucu madde ticareti',
                requiredConcepts: ['uyusturucu madde ticareti', 'TCK 188'],
                supportConcepts: ['ticaret kasti', 'saglama'],
                negativeConcepts: ['kira', 'alacak'],
            },
        });

        expect(embeddingModule.getEmbedding).toHaveBeenCalled();
        const [embeddingQuery, embeddingTask] = vi.mocked(embeddingModule.getEmbedding).mock.calls[0] || [];
        const normalizedEmbeddingQuery = String(embeddingQuery || '').toLocaleLowerCase('tr-TR');
        expect(normalizedEmbeddingQuery).toContain('tck 188');
        expect(normalizedEmbeddingQuery).toContain('ticaret kasti');
        expect(embeddingTask).toBe('RETRIEVAL_QUERY');
    }, 15000);

    it('uses the agentic embedding query for kira tahliye searches', async () => {
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        const fetchMock = createBedestenFetchMock({
            searchPayloads: [
                createSearchPayload([
                    {
                        documentId: 'kira-embed',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '3. Hukuk Dairesi',
                        esasNo: '2025/501',
                        kararNo: '2026/601',
                        kararTarihiStr: '20.01.2026',
                    },
                ]),
            ],
            documentTexts: [
                'TBK 315 uyarinca kiracinin temerrudu, mecurun tahliyesi ve ihtarname kosullari degerlendirilmistir.',
            ],
        });
        vi.stubGlobal('fetch', fetchMock);

        const embeddingModule = await import('../lib/legal/embeddingReranker.js');
        vi.mocked(embeddingModule.isEmbeddingRerankEnabled).mockReturnValue(true);
        vi.mocked(embeddingModule.getEmbedding).mockResolvedValue([0.21, 0.55]);

        const {
            searchLegalDecisionsViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        await searchLegalDecisionsViaSimpleBedesten({
            source: 'all',
            rawQuery: 'Kiracim kirasini odemiyor, temerrut nedeniyle tahliye istiyorum.',
            filters: { searchArea: 'auto', birimAdiCandidates: ['H3'] },
            searchMode: 'pro',
            legalSearchPacket: {
                primaryDomain: 'borclar',
                caseType: 'borclar_kira',
                searchSeedText: 'kira temerrut tahliye',
                requiredConcepts: ['kira', 'temerrut', 'tahliye'],
                supportConcepts: ['TBK 315', 'ihtarname'],
                negativeConcepts: ['bosanma', 'nafaka'],
            },
        });

        expect(embeddingModule.getEmbedding).toHaveBeenCalled();
        const [embeddingQuery, embeddingTask] = vi.mocked(embeddingModule.getEmbedding).mock.calls[0] || [];
        const normalizedEmbeddingQuery = String(embeddingQuery || '').toLocaleLowerCase('tr-TR');
        expect(normalizedEmbeddingQuery).toContain('tbk 315');
        expect(normalizedEmbeddingQuery).toContain('temerrut');
        expect(normalizedEmbeddingQuery).toContain('mecur');
        expect(normalizedEmbeddingQuery).toContain('tahliye');
        expect(embeddingTask).toBe('RETRIEVAL_QUERY');
    });

    it('converts html document content into plain markdown-like text', async () => {
        const encodedHtml = Buffer.from(
            '<h1>Karar</h1><p>Davaci haklidir.</p><ul><li>Bozma</li></ul>',
            'utf-8'
        ).toString('base64');

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createJsonResponse({
            data: {
                content: encodedHtml,
                mimeType: 'text/html',
            },
        })));

        const {
            getLegalDocumentViaSimpleBedesten,
        } = await import('../lib/legal/simpleBedestenService.js');

        const payload = await getLegalDocumentViaSimpleBedesten({
            source: 'yargitay',
            documentId: '998877',
        });

        expect(payload.document).toContain('# Karar');
        expect(payload.document).toContain('Davaci haklidir.');
        expect(payload.document).toContain('- Bozma');
        expect(payload.diagnostics.provider).toBe('http');
    });

    it('supports anayasa source documents through direct document urls', async () => {
        const {
            __testables,
            supportsSimpleBedestenDocument,
            supportsSimpleBedestenSearch,
        } = await import('../lib/legal/simpleBedestenService.js');

        expect(supportsSimpleBedestenSearch({
            source: 'anayasa',
            filters: { searchArea: 'auto' },
        })).toBe(true);
        expect(supportsSimpleBedestenDocument({
            source: 'anayasa',
            documentUrl: 'https://kararlarbilgibankasi.anayasa.gov.tr/BB/2022/12345',
        })).toBe(true);
        expect(__testables.resolveSimpleBedestenProvider()).toBe('http');
    });
});
// @ts-nocheck
