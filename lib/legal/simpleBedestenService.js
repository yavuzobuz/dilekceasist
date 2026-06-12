import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sanitizeLegalInput } from './legal-text-utils.js';
import {
    normalizeExplicitLegalSearchPacket,
    resolveLegalSearchContract,
} from './legal-search-packet-adapter.js';
import { buildSkillBackedSearchPackage } from './legal-search-skill.js';
import { expandQueryWithGemini } from '../../backend/gemini/legal-search-plan-core.js';
import { generateAgenticDomainSignals } from '../../backend/gemini/agentic-domain-signals.js';
import { getGeminiClient, GEMINI_FLASH_PREVIEW_MODEL_NAME } from '../../backend/gemini/_shared.js';
import { buildAgentSignalBundle, judgeDecisionSet } from './agentPipeline.js';
import {
    computeEmbeddingScore,
    getEmbedding,
    isEmbeddingRerankEnabled,
    mergeDocumentScores,
} from './embeddingReranker.js';
import { docFetchRequest, parseRetryAfterMs } from './requestThrottle.js';
import {
    DEFAULT_DOMAIN_PROFILE_ID,
    normalizeDomainId,
} from './legalDomainProfiles.js';
import { buildOfficialSearchStrategy } from './legal-source-strategy.js';
import { applyStrictVerificationGate } from './legal-result-verification.js';
import { applyPrecedentApplicabilityScoring } from './legal-precedent-scoring.js';
import { buildLegalQueryProfile } from './legal-query-profiles.js';

const SIMPLE_BEDESTEN_BASE_URL = String(
    process.env.LEGAL_SIMPLE_BEDESTEN_URL || 'https://bedesten.adalet.gov.tr'
).trim().replace(/\/+$/g, '');

const SIMPLE_BEDESTEN_TIMEOUT_MS = Math.max(
    5000,
    Math.min(60000, Number(process.env.LEGAL_SIMPLE_BEDESTEN_TIMEOUT_MS || 20000))
);
const IS_TEST_RUNTIME = String(process.env.VITEST || '').trim() === 'true'
    || String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test';
const SIMPLE_BEDESTEN_REQUEST_THROTTLE_MS = Math.max(
    0,
    Math.min(
        10000,
        Number(process.env.LEGAL_BEDESTEN_REQUEST_THROTTLE_MS || process.env.LEGAL_BEDESTEN_SEARCH_THROTTLE_MS || (IS_TEST_RUNTIME ? 0 : 3200))
    )
);
const SIMPLE_BEDESTEN_429_COOLDOWN_MS = Math.max(
    SIMPLE_BEDESTEN_REQUEST_THROTTLE_MS,
    Math.min(
        60000,
        Number(process.env.LEGAL_BEDESTEN_429_COOLDOWN_MS || (IS_TEST_RUNTIME ? 0 : 12000))
    )
);
const SIMPLE_BEDESTEN_429_MAX_COOLDOWN_MS = Math.max(
    SIMPLE_BEDESTEN_429_COOLDOWN_MS,
    Math.min(
        120000,
        Number(process.env.LEGAL_BEDESTEN_429_MAX_COOLDOWN_MS || (IS_TEST_RUNTIME ? 1000 : 60000))
    )
);
const SIMPLE_BEDESTEN_429_INTERNAL_RETRY_ENABLED = ['1', 'true', 'yes', 'on'].includes(
    String(process.env.LEGAL_BEDESTEN_429_INTERNAL_RETRY || '').trim().toLowerCase()
);
const KARAKAZI_HYBRID_ENABLED = String(process.env.LEGAL_KARAKAZI_HYBRID || '1').trim() !== '0';
const KARAKAZI_HYBRID_RESULT_LIMIT = Math.max(
    3,
    Math.min(10, Number(process.env.LEGAL_KARAKAZI_HYBRID_RESULT_LIMIT || 6))
);
const KARAKAZI_HYBRID_MODEL =
    process.env.GEMINI_KEYWORD_MODEL
    || GEMINI_FLASH_PREVIEW_MODEL_NAME;
const DEFAULT_YARGI_MCP_CLOUD_RUN_BASE_URL = String(
    process.env.YARGI_MCP_CLOUD_RUN_URL
    || 'https://yargi-mcp-31672947775.europe-west4.run.app'
).trim().replace(/\/+$/g, '');
const execFileAsync = promisify(execFile);

const SIMPLE_BEDESTEN_HEADERS = {
    Accept: '*/*',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    AdaletApplicationName: 'UyapMevzuat',
    'Content-Type': 'application/json; charset=utf-8',
    Origin: 'https://mevzuat.adalet.gov.tr',
    Referer: 'https://mevzuat.adalet.gov.tr/',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-site',
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
};

const SEARCH_ENDPOINT = '/emsal-karar/searchDocuments';
const DOCUMENT_ENDPOINT = '/emsal-karar/getDocumentContent';
const SIMPLE_DEFAULT_PAGE_SIZE = 20;
const SIMPLE_PRO_PAGE_SIZE = 35;
const SIMPLE_MAX_TARGET_BIRIM_CODES = Math.max(
    2,
    Math.min(6, Number(process.env.LEGAL_SIMPLE_MAX_TARGET_BIRIM_CODES || 4))
);
const SIMPLE_PARALLEL_VARIANT_LIMIT = Math.max(
    1,
    Math.min(5, Number(process.env.LEGAL_SIMPLE_PARALLEL_VARIANT_LIMIT || 5))
);
const SIMPLE_EXPANDED_PACKET_VARIANT_LIMIT = Math.max(
    SIMPLE_PARALLEL_VARIANT_LIMIT,
    Math.min(10, Number(process.env.LEGAL_SIMPLE_EXPANDED_PACKET_VARIANT_LIMIT || 10))
);
const SIMPLE_CONTENT_DOC_CONCURRENCY = Math.max(
    1,
    Math.min(6, Number(process.env.LEGAL_SIMPLE_CONTENT_DOC_CONCURRENCY || 4))
);
const SIMPLE_METADATA_CANDIDATE_LIMIT = Math.max(
    100,
    Math.min(150, Number(process.env.LEGAL_SIMPLE_METADATA_CANDIDATE_LIMIT || process.env.LEGAL_SIMPLE_MAX_CANDIDATES || 125))
);
const SIMPLE_MAX_CANDIDATE_LIMIT = Math.max(
    15,
    Math.min(100, Number(process.env.LEGAL_SIMPLE_MAX_CANDIDATES || 35))
);
const SIMPLE_CONTENT_FETCH_LIMIT = Math.max(
    3,
    Math.min(
        30,
        Number(process.env.LEGAL_CONTENT_RERANK_CANDIDATES || process.env.LEGAL_SIMPLE_CONTENT_FETCH_LIMIT || (IS_TEST_RUNTIME ? 25 : 15))
    )
);
const SIMPLE_UNIFIED_RETRIEVAL_QUERY_LIMIT = Math.max(
    4,
    Math.min(20, Number(process.env.LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT || (IS_TEST_RUNTIME ? 20 : 10)))
);
const SIMPLE_ZERO_RESULT_RECOVERY_QUERY_LIMIT = Math.max(
    2,
    Math.min(8, Number(process.env.LEGAL_ZERO_RESULT_RECOVERY_QUERY_LIMIT || (IS_TEST_RUNTIME ? 8 : 5)))
);
const isManualRecallEnabled = () => String(process.env.LEGAL_MANUAL_RECALL_ENABLED || '1').trim() === '1';
const areDomainSkillsDisabled = () => {
    const explicitDisable = String(process.env.LEGAL_DISABLE_DOMAIN_SKILLS || '').trim();
    if (explicitDisable === '1') return true;
    const explicitUse = String(process.env.LEGAL_USE_DOMAIN_SKILLS || '1').trim().toLowerCase();
    return ['0', 'false', 'no', 'off'].includes(explicitUse);
};

const createAsyncLimit = (concurrency = 4) => {
    let active = 0;
    const queue = [];

    const next = () => {
        if (active >= concurrency || queue.length === 0) return;
        active += 1;
        const { fn, resolve, reject } = queue.shift();
        fn()
            .then(resolve)
            .catch(reject)
            .finally(() => {
                active -= 1;
                next();
            });
    };

    return (fn) => new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        next();
    });
};

const SIMPLE_SOURCE_COURTS = {
    all: ['YARGITAYKARARI', 'DANISTAYKARAR'],
    yargitay: ['YARGITAYKARARI'],
    danistay: ['DANISTAYKARAR'],
    anayasa: ['ANAYASA'],
};

const SIMPLE_SEARCH_AREA_COURTS = {
    auto: ['YARGITAYKARARI', 'DANISTAYKARAR'],
    ceza: ['YARGITAYKARARI'],
    hukuk: ['YARGITAYKARARI'],
    danistay: ['DANISTAYKARAR'],
    bam: ['ISTINAFHUKUK'],
};

const BEDDESTEN_ITEM_SOURCE_MAP = {
    YARGITAYKARARI: 'yargitay',
    DANISTAYKARAR: 'danistay',
    YERELHUKUK: 'uyap',
    ISTINAFHUKUK: 'uyap',
    KYB: 'uyap',
};

const QUERY_STOPWORDS = new Set([
    've', 'veya', 'ile', 'icin', 'ama', 'fakat', 'gibi', 'olan', 'olarak', 'bir', 'bu', 'su',
    'daha', 'kadar', 'sonra', 'once', 'tum', 'her', 'davaci', 'davali', 'muvekkil', 'sanik',
    'mahkeme', 'karar', 'davasi', 'dosya', 'nedeniyle', 'sebebiyle', 'kapsaminda', 'geregi',
    'gerektigi', 'iddia', 'savunma', 'olay', 'metin', 'talepleri', 'talebi', 'edilmesi',
    'mahkemece', 'mahkemesince', 'dairesince', 'istinaf', 'temyiz', 'bozma', 'direnme',
    'esastan', 'reddine', 'duzeltilerek', 'uyarinca', 'maddeleri', 'maddesi', 'tarihli',
    'tarihli', 'tarihinin', 'sayili', 'hukuki', 'surec', 'hukuki', 'hukumlerin', 'hukumleri',
    'hukum', 'verilen', 'gonderilen', 'gonderildigi', 'inceleme', 'kararin', 'kararina',
    'karariyla', 'mahsuba',
]);

const SHORT_LEGAL_TOKENS = new Set([
    'tck', 'cmk', 'tbk', 'tmk', 'hmk', 'iik', 'ttk', 'iyuk', 'vuk', 'sgk', 'bam',
]);

const DANISTAY_BIRIM_PREFIXES = new Set(['D', 'V']);
const YARGITAY_BIRIM_PREFIXES = new Set(['H', 'C']);
const SPECIAL_BIRIM_CODES = new Set(['HGK', 'CGK', 'VDDK']);

const COMPACT_QUERY_PHRASE_ANCHORS = [
    'cocugun cinsel istismari',
    'cinsel istismar',
    'kisiyi hurriyetinden yoksun kilma',
    'itirazin iptali',
    'menfi tespit',
    'istirdat davasi',
    'ise iade',
    'gecersiz fesih',
    'kidem tazminati',
    'ihbar tazminati',
    'fazla mesai',
    'bosanma',
    'velayet',
    'nafaka',
    'tam yargi davasi',
    'hizmet kusuru',
    'idari para cezasi',
    'uyusturucu madde',
    'kullanmak icin bulundurma',
    'uyusturucu madde ticareti',
    'hirsizlik',
    'guveni kotuye kullanma',
    'sebepsiz zenginlesme',
    'sozlesmeye aykirilik',
    'ticari temerrut',
    'haksiz fiil',
    'muris muvazaasi',
];

const CEZA_DRUG_SUBSTANCE_TOKENS = [
    'metamfetamin',
    'kokain',
    'eroin',
    'pregabalin',
    'kannabinoid',
    'sentetik',
];

const CEZA_DRUG_EVIDENCE_TOKENS = [
    'paketleme',
    'fiziki',
    'takip',
    'kullanici',
    'tanik',
];

const PROCEDURAL_DECISION_MARKERS = [
    'temyiz isteminin reddi',
    'temyiz istemi',
    'temyiz sebepleri',
    'esastan reddi',
    'istinaf basvurusunun esastan reddi',
    'karsi oy',
    'karsi oy gerekcesi',
    'hukuka kesin aykirilik',
    'cmk 294',
    'cmk 298',
    'sure asimi',
    'usulden ret',
    'gorev yonunden',
    'yetki yonunden',
    'karar kaldirma',
    'kesinlik siniri',
    'ilk inceleme',
    'dava sarti',
];

const DOMAIN_SUBSTANTIVE_SIGNAL_MAP = {
    ceza: [
        'tck 188',
        'tck 191',
        'uyusturucu madde ticareti',
        'kullanmak icin bulundurma',
        'ticaret kasti',
        'kisisel kullanim siniri',
        'fiziki takip',
        'kullanici tanik',
        'paketleme',
        'supheden sanik yararlanir',
    ],
    is_hukuku: [
        'ise iade',
        'gecersiz fesih',
        'kidem tazminati',
        'ihbar tazminati',
        'fazla mesai',
        'mobbing',
        'sendikal fesih',
        'ise baslatmama',
    ],
    aile: [
        'bosanma',
        'kusur durumu',
        'velayet',
        'nafaka',
        'ziynet',
        'mal rejimi',
        'kisisel iliski',
    ],
    borclar: [
        'sozlesmeye aykirilik',
        'haksiz fiil',
        'sebepsiz zenginlesme',
        'temerrut',
        'kira',
        'vekalet',
    ],
    ticaret: [
        'anonim sirket',
        'limited sirket',
        'genel kurul',
        'haksiz rekabet',
        'cek',
        'bono',
        'konkordato',
        'ticari defter',
    ],
    idare: [
        'idari islem',
        'iptal davasi',
        'tam yargi',
        'hizmet kusuru',
        'yurutmenin durdurulmasi',
        'olcululuk',
        'hukuki guvenlik',
        'savunma hakki',
    ],
    vergi: [
        'tarhiyat',
        'vergi ziyai',
        'kdv indirimi',
        'sahte fatura',
        'inceleme raporu',
        'uzlasma',
    ],
    icra: [
        'itirazin iptali',
        'menfi tespit',
        'istirdat',
        'odeme emri',
        'haczedilemezlik',
        'icra inkar tazminati',
    ],
    tuketici: [
        'ayipli mal',
        'ayipli hizmet',
        'cayma hakki',
        'bedel iadesi',
        'hakem heyeti',
        'garanti',
    ],
    sigorta: [
        'sigorta',
        'hasar',
        'deger kaybi',
        'rucu',
        'teminat',
        'kasko',
        'trafik sigortasi',
    ],
    gayrimenkul: [
        'tapu iptali ve tescil',
        'muris muvazaasi',
        'ortakligin giderilmesi',
        'elatmanin onlenmesi',
        'ecrimisil',
        'kira tahliye',
        'kira tespiti',
        'kat mulkiyeti',
    ],
    miras: [
        'muris muvazaasi',
        'tenkis',
        'vasiyetname',
        'tereke',
        'sakli pay',
        'mirasin reddi',
    ],
    anayasa: [
        'anayasa mahkemesi',
        'bireysel basvuru',
        'ihlal',
        'adil yargilanma',
        'ifade ozgurlugu',
        'mulkiyet hakki',
        'makul sure',
    ],
};

const DOMAIN_SUBSTANTIVE_SIGNAL_EXPANSIONS = {
    ceza: [
        'uyusturucu madde', 'hassas terazi', 'telefon incelemesi', 'hts kaydi', 'ele gecirilen miktar',
        'adli arama', 'hukuka aykiri delil', 'arama karari', 'kasten yaralama', 'kasten oldurme',
        'cinsel istismar', 'hirsizlik', 'nitelikli hirsizlik', 'dolandiricilik', 'santaj',
        'tehdit', 'hakaret', 'guveni kotuye kullanma', 'bilisim sucu', 'resmi belgede sahtecilik',
    ],
    is_hukuku: [
        'ucret alacagi', 'yillik izin ucreti', 'hafta tatili', 'ubgt',
        'fazla mesai', 'fazla calisma', 'fazla surelerle calisma', 'bordro', 'ucret hesap pusulasi',
        'puantaj', 'devam cizelgesi', 'ise giris cikis kayitlari', 'elektronik ortam kayitlari', 'serbest zaman',
        'is guvencesi', 'feshin gecersizligi', 'bosta gecen sure ucreti', 'ise baslatmama tazminati',
        'hakli fesih', 'gecerli neden', 'performans dusuklugu', 'alt isveren',
        'hizmet tespiti', 'is kazasi', 'meslek hastaligi', 'sendikal tazminat',
    ],
    aile: [
        'evlilik birliginin temelinden sarsilmasi', 'maddi tazminat', 'manevi tazminat', 'istirak nafakasi',
        'yoksulluk nafakasi', 'tedbir nafakasi', 'aile konutu', 'cocugun ustun yarari',
        'mal paylasimi', 'katilma alacagi', '6284 sayili kanun', 'uzaklastirma',
        'soybagi', 'babalik davasi',
    ],
    borclar: [
        'borcun ifasi', 'borca aykirilik', 'alacak davasi', 'maddi tazminat',
        'manevi tazminat', 'munzam zarar', 'menfi zarar', 'muspet zarar',
        'vekaletsiz is gorme', 'alacagin temliki', 'kefalet', 'cezai sart',
        'eser sozlesmesi', 'adi ortaklik', 'kira sozlesmesi', 'faiz alacagi',
    ],
    ticaret: [
        'ortaklar kurulu', 'sermaye artirimi', 'tasfiye', 'marka hakki',
        'patent hakki', 'ticari faiz', 'cari hesap', 'kiymetli evrak',
        'iflas', 'sira cetveli', 'acente', 'konkordato muhleti',
        'rekabet yasagi', 'banka teminati', 'hamiline cek', 'pay sahipligi',
    ],
    idare: [
        'idari para cezasi', 'disiplin cezasi', 'ruhsat iptali', 'kamulastirmasiz el atma',
        'belediye encumeni', 'imar para cezasi', 'yikim karari', 'yetki unsuru',
        'sekil unsuru', 'sebep unsuru', 'konu unsuru', 'amac unsuru',
        'savunma hakki', 'kazanilmis hak', 'hukuki guvenlik ilkesi', 'mulkiyet hakki ihlali',
    ],
    vergi: [
        'tarhiyatin iptali', 'vergi cezasi', 'sahte belge', 'muhteviyati itibariyla yaniltici belge',
        'e-defter', 'e-fatura', 'kurumlar vergisi', 'gelir vergisi',
        'kdv iadesi', 'odeme emri', 'uzlasma talebi', 'inceleme tutanagi',
    ],
    icra: [
        'itirazin kaldirilmasi', 'kambiyo takibi', 'imzaya itiraz', 'haciz',
        'ihalenin feshi', 'kiymet takdiri', 'konkordato', 'iflas',
        'rehnin paraya cevrilmesi', 'sira cetveli', 'maas haczi', 'borca itiraz',
    ],
    tuketici: [
        'hakem heyeti karari', 'mesafeli satis', 'garanti belgesi', 'servis kaydi',
        'paket tur', 'abonelik sozlesmesi', 'bedel indirimi', 'urun degisimi',
        'onarim hakki', 'on bilgilendirme', 'devre tatil', 'konut satisi',
    ],
    sigorta: [
        'sigorta tahkim', 'sigorta tahkim komisyonu', 'eksper raporu', 'riziko',
        'pert total', 'alkollu surus', 'munhasiran illiyet', 'zorunlu mali sorumluluk',
        'hasar dosyasi', 'yangin sigortasi', 'saglik sigortasi', 'hayat sigortasi',
        'is durmasi zarari', 'sovtaj', 'muafiyet', 'sigorta genel sartlari',
    ],
    gayrimenkul: [
        'tapu iptali', 'tescil davasi', 'yolsuz tescil', 'muvazaali devir',
        'kat karsiligi insaat', 'tasinmaz satis vaadi', 'payli mulkiyet', 'elbirligi mulkiyeti',
        'kat irtifaki', 'yonetim plani', 'ortak alan', 'aidat borcu',
        'komsuluk hukuku', 'fuzuli isgal', 'mulkiyet hakki', 'kamulastirmasiz el atma',
    ],
    miras: [
        'vasiyetnamenin iptali', 'mirasin paylastirilmasi', 'veraset ilami', 'miras sozlesmesi',
        'mirasciliktan cikarma', 'olume bagli tasarruf', 'fiil ehliyeti', 'sakli pay ihlali',
        'reddi miras', 'paylasma sozlesmesi', 'art mirasci', 'miras payi devri',
    ],
};

const NUMERIC_SIGNAL_TOKEN_PATTERN = /^\d{3,4}(?:[./-]\d+)*$/;

const PROCEDURAL_NOISE_PATTERNS = [
    /\b\d{1,4}-\d{1,5}\b/g,
    /\b\d{1,2}\.\d{1,2}\.\d{4}\b/g,
];

const PROCEDURAL_NOISE_TOKENS = new Set([
    'agir', 'ceza', 'mahkemesi', 'bolge', 'adliye', 'baskanligi', 'cumhuriyet', 'bassavciligi',
    'ozel', 'dairece', 'kurulunca', 'kurulunca', 'kurulu', 'genel', 'teblignamesi', 'katilan',
    'magdur', 'taniklarin', 'taniklar', 'muhakemesi', 'kanunu', 'maddesi', 'maddelerinin',
    'sayi', 'tarih', 'hapis', 'cezasi', 'hak', 'yoksunluguna',
]);

const WEAK_LONGFORM_SIGNAL_TERMS = new Set([
    'karsi taraf',
    'taraf',
    'davaci',
    'davali',
    'basvuran',
    'sanik',
    'supheli',
    'magdur',
    'hakkinda',
    'ileri',
    'surmektedir',
    'savunmaktadir',
    'belirtmektedir',
    'talep etmektedir',
    'aranan emsal',
    'dosyada',
    'daha once',
    'mesajlarin',
    'konuttan uzaklastirilmasini',
    'uzaklastirilmasini iletisim',
]);

const TURKISH_MOJIBAKE_REPAIRS = [
    ['\u00c3\u00a7', '\u00e7'],
    ['\u00c3\u2021', '\u00c7'],
    ['\u00c3\u00b6', '\u00f6'],
    ['\u00c3\u2013', '\u00d6'],
    ['\u00c3\u00bc', '\u00fc'],
    ['\u00c3\u0153', '\u00dc'],
    ['\u00c4\u00b1', '\u0131'],
    ['\u00c4\u00b0', '\u0130'],
    ['\u00c4\u0178', '\u011f'],
    ['\u00c4\u017e', '\u011e'],
    ['\u00c5\u0178', '\u015f'],
    ['\u00c5\u017e', '\u015e'],
];

const repairTurkishMojibake = (value = '') =>
    TURKISH_MOJIBAKE_REPAIRS.reduce(
        (text, [broken, repaired]) => text.replaceAll(broken, repaired),
        String(value || '')
    );

const normalizeText = (value = '') =>
    repairTurkishMojibake(value)
        .toLocaleLowerCase('tr-TR')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\u0131/g, 'i')
        .replace(/[^a-z0-9\s./-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

const CONTRAST_MARKERS = new Set(['degil', 'haric', 'disinda']);
const CONTRAST_QUERY_STOPWORDS = new Set([
    'arama',
    'karar',
    'karari',
    'kararlari',
    'kararlarini',
    'konulu',
    'kapsaminda',
    'mahkemesi',
    'hukuk',
    'dava',
    'davasi',
    'istem',
    'talep',
    'uyusmazlik',
    'sonuc',
    'olarak',
    'oncelemelidir',
]);

const buildContrastContext = (value = '') => {
    const words = normalizeText(value).split(/\s+/).filter(Boolean);
    if (words.length === 0) {
        return {
            affirmativeText: '',
            excludedText: '',
        };
    }

    const excludedIndexes = new Set();
    words.forEach((word, index) => {
        if (!CONTRAST_MARKERS.has(word)) return;
        const start = Math.max(0, index - 10);
        for (let cursor = start; cursor <= index; cursor += 1) {
            excludedIndexes.add(cursor);
        }
    });

    return {
        affirmativeText: words.filter((_, index) => !excludedIndexes.has(index)).join(' '),
        excludedText: words.filter((_, index) => excludedIndexes.has(index)).join(' '),
    };
};

const getContrastExcludedTokens = (excludedText = '') =>
    dedupeList(
        normalizeText(excludedText)
            .split(/\s+/)
            .filter((token) => token.length >= 4 && !CONTRAST_QUERY_STOPWORDS.has(token))
    );

const filterQueriesAgainstExcludedText = (queries = [], excludedText = '') => {
    const excludedTokens = getContrastExcludedTokens(excludedText);
    if (excludedTokens.length === 0) return dedupeList((Array.isArray(queries) ? queries : []).filter(Boolean));

    return dedupeList((Array.isArray(queries) ? queries : []).filter(Boolean))
        .filter((query) => {
            const normalizedQuery = normalizeText(query);
            if (!normalizedQuery) return false;
            return !excludedTokens.some((token) => normalizedQuery.includes(token));
        });
};

const LEGAL_CONCEPT_ALIASES = {
    'pay sahipligi': ['pay sahibi', 'pay sahipleri', 'ortak sifati', 'ortaklik sifati', 'hissedar'],
    'cagri usulsuzlugu': ['usulsuz cagri', 'cagrisiz', 'cagri yapilmadan', 'usulune uygun cagri', 'usulune uygun cagrilm'],
};

const getLooseTokenPrefixLength = (left = '', right = '') => {
    const limit = Math.min(left.length, right.length);
    let index = 0;
    while (index < limit && left[index] === right[index]) index += 1;
    return index;
};

const tokenLooselyMatches = (left = '', right = '') => {
    if (!left || !right) return false;
    if (left === right) return true;
    const minimumLength = Math.min(left.length, right.length);
    const requiredPrefix = Math.max(4, Math.min(6, Math.ceil(minimumLength * 0.6)));
    return getLooseTokenPrefixLength(left, right) >= requiredPrefix;
};

const tokenizeConceptMatchText = (value = '') =>
    normalizeText(value)
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 3 && !QUERY_STOPWORDS.has(token));

const conceptLooselyMatchesText = (haystack = '', concept = '') => {
    const conceptTokens = tokenizeConceptMatchText(concept);
    if (conceptTokens.length === 0) return false;
    const haystackTokens = tokenizeConceptMatchText(haystack);
    if (haystackTokens.length === 0) return false;

    const hitCount = conceptTokens.filter((token) =>
        haystackTokens.some((haystackToken) => tokenLooselyMatches(token, haystackToken))
    ).length;
    const requiredHits = conceptTokens.length <= 3
        ? conceptTokens.length
        : Math.max(3, Math.ceil(conceptTokens.length * 0.7));
    return hitCount >= requiredHits;
};

const conceptMatchesText = (haystack = '', concept = '') => {
    const normalizedConcept = normalizeText(concept);
    if (!normalizedConcept) return false;
    if (haystack.includes(normalizedConcept)) return true;
    const aliases = LEGAL_CONCEPT_ALIASES[normalizedConcept] || [];
    if (aliases.some((alias) => {
        const normalizedAlias = normalizeText(alias);
        return normalizedAlias && haystack.includes(normalizedAlias);
    })) return true;
    return conceptLooselyMatchesText(haystack, normalizedConcept);
};

const isQuerySignalToken = (token = '') =>
    token.length >= 4 || SHORT_LEGAL_TOKENS.has(token) || NUMERIC_SIGNAL_TOKEN_PATTERN.test(token);

const normalizeForCompactQuery = (value = '') => {
    let normalized = normalizeText(value);
    for (const pattern of PROCEDURAL_NOISE_PATTERNS) {
        normalized = normalized.replace(pattern, ' ');
    }

    return normalized
        .split(/\s+/)
        .filter((token) => token && !PROCEDURAL_NOISE_TOKENS.has(token))
        .join(' ')
        .trim();
};

const dedupeList = (values = []) => {
    const ordered = [];
    const seen = new Set();

    for (const value of Array.isArray(values) ? values : [values]) {
        const compact = collapseRepeatedLegalPhrase(String(value || '').replace(/\s+/g, ' ').trim());
        const normalized = normalizeText(compact);
        if (!compact || !normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        ordered.push(compact);
    }

    return ordered;
};

const collapseRepeatedLegalPhrase = (value = '') => {
    const compact = String(value || '').replace(/\s+/g, ' ').trim();
    const tokens = compact.split(/\s+/).filter(Boolean);
    if (tokens.length < 4 || tokens.length % 2 !== 0) return compact;
    const midpoint = tokens.length / 2;
    const left = normalizeText(tokens.slice(0, midpoint).join(' '));
    const right = normalizeText(tokens.slice(midpoint).join(' '));
    return left && left === right ? tokens.slice(0, midpoint).join(' ') : compact;
};

const mergePacketSearchVariants = ({
    baseVariants = [],
    additions = [],
    additionMode = 'gemini_dynamic',
    limit = SIMPLE_EXPANDED_PACKET_VARIANT_LIMIT,
} = {}) => {
    const merged = [];
    const seen = new Set();

    const addVariant = (query = '', mode = undefined) => {
        const normalizedQuery = sanitizeLegalInput(query).text;
        const key = normalizeText(normalizedQuery);
        if (!normalizedQuery || !key || seen.has(key)) return;
        seen.add(key);
        merged.push({
            query: normalizedQuery,
            mode: String(mode || '').trim() || undefined,
        });
    };

    for (const variant of Array.isArray(baseVariants) ? baseVariants : []) {
        addVariant(variant?.query, variant?.mode);
        if (merged.length >= limit) return merged;
    }

    for (const variant of Array.isArray(additions) ? additions : []) {
        if (typeof variant === 'string') {
            addVariant(variant, additionMode);
        } else {
            addVariant(variant?.query, variant?.mode || additionMode);
        }
        if (merged.length >= limit) break;
    }

    return merged;
};

const mergeSignalEntries = (base = [], additions = [], limit = 48) =>
    dedupeList([...(Array.isArray(base) ? base : []), ...(Array.isArray(additions) ? additions : [])]).slice(0, limit);

const normalizeLegalSearchPacket = (packet = null) => {
    return normalizeExplicitLegalSearchPacket(packet);
};

const normalizeRoutingProfile = (profile = null) => {
    if (!profile || typeof profile !== 'object') return null;

    const primaryBirimCodes = dedupeBirimCodes(profile.primaryBirimCodes || [], 6);
    const secondaryBirimCodes = dedupeBirimCodes(profile.secondaryBirimCodes || [], 8);
    const routingMode = 'semantic_content';

    return {
        primaryDomain: normalizeDomainId(profile.primaryDomain || '', DEFAULT_DOMAIN_PROFILE_ID),
        subdomain: String(profile.subdomain || '').trim() || '',
        sourcePolicy: normalizeSource(profile.sourcePolicy || ''),
        routingMode,
        mustConcepts: dedupeList(Array.isArray(profile.mustConcepts) ? profile.mustConcepts : []).slice(0, 12),
        supportConcepts: dedupeList(Array.isArray(profile.supportConcepts) ? profile.supportConcepts : []).slice(0, 12),
        denyConcepts: dedupeList(Array.isArray(profile.denyConcepts) ? profile.denyConcepts : []).slice(0, 16),
        primaryBirimCodes,
        secondaryBirimCodes,
        strictMatchMode: String(profile.strictMatchMode || '').trim() || 'query_core',
    };
};

const buildPacketDrivenQuerySeedText = (packet = null, fallbackText = '') => {
    const candidate = dedupeList([
        packet?.searchSeedText,
        packet?.caseType,
        packet?.coreIssue,
        ...(packet?.requiredConcepts || []).slice(0, 3),
        ...(packet?.supportConcepts || []).slice(0, 2),
    ]).join(' ').trim();

    return candidate || fallbackText;
};

const buildPacketDrivenRawText = ({
    packet = null,
    keywordText = '',
    rawQueryText = '',
} = {}) =>
    dedupeList([
        buildPacketDrivenQuerySeedText(packet, ''),
        keywordText,
        rawQueryText,
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
        ...(packet?.evidenceConcepts || []),
        ...(packet?.negativeConcepts || []),
    ]).join(' ').trim();

const buildSemanticEmbeddingQuery = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    packet = null,
    skillPlan = null,
} = {}) => {
    const domainLeadMap = {
        ceza: 'ceza uyusmazligi ve suca iliskin emsal karar aramasi',
        aile: 'aile hukuku uyusmazligina iliskin emsal karar aramasi',
        icra: 'icra ve iflas uyusmazligina iliskin emsal karar aramasi',
        is_hukuku: 'is hukuku uyusmazligina iliskin emsal karar aramasi',
        borclar: 'borclar hukuku uyusmazligina iliskin emsal karar aramasi',
        gayrimenkul: 'gayrimenkul uyusmazligina iliskin emsal karar aramasi',
        miras: 'miras uyusmazligina iliskin emsal karar aramasi',
        ticaret: 'ticari uyusmazliga iliskin emsal karar aramasi',
        tuketici: 'tuketici uyusmazligina iliskin emsal karar aramasi',
        idare: 'idari uyusmazliga iliskin emsal karar aramasi',
    };

    const semanticSynonyms = [];
    const semanticContext = normalizeText([
        rawText,
        querySeedText,
        packet?.caseType,
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ].filter(Boolean).join(' '));
    if (
        primaryDomain === 'borclar'
        && semanticContext.includes('kira')
        && (semanticContext.includes('tahliye') || semanticContext.includes('temerrut'))
    ) {
        semanticSynonyms.push('mecur');
    }

    const conceptSummary = dedupeList([
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
        ...(skillPlan?.requiredConcepts || skillPlan?.mustConcepts || []),
        ...semanticSynonyms,
    ]).slice(0, 6).join(', ');

    const parts = [
        domainLeadMap[primaryDomain] || 'emsal karar aramasi',
        String(packet?.caseType || '').trim(),
        String(packet?.hukukiMesele || packet?.legalIssue || '').trim(),
        conceptSummary ? `odak kavramlar: ${conceptSummary}` : '',
        String(querySeedText || '').trim(),
        String(rawText || '').trim(),
    ].filter(Boolean);

    return sanitizeLegalInput(parts.join('. ')).text.slice(0, 900).trim();
};

const inferPacketContrastConcepts = (packet = null) => {
    const packetText = normalizeText([
        packet?.searchSeedText,
        packet?.coreIssue,
        packet?.caseType,
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ].filter(Boolean).join(' '));

    if (/(?:tck\s*191|kullanmak icin|kullanma sucu|kullanim sucu|kisisel kullanim|kullanim siniri|kendi kullanimi|sadece kullanim)/.test(packetText)) {
        return ['tck 191', 'kullanmak icin bulundurma', 'kisisel kullanim siniri'];
    }

    return [];
};

const buildPacketBackedSkillPlan = (packet = null, fallbackPlan = null) => {
    if (!packet) return fallbackPlan;

    return {
        ...(fallbackPlan || {}),
        primaryDomain: packet.primaryDomain || fallbackPlan?.primaryDomain,
        retrievalConcepts: (packet.requiredConcepts && packet.requiredConcepts.length > 0)
            ? packet.requiredConcepts
            : (fallbackPlan?.retrievalConcepts || []),
        supportConcepts: (packet.supportConcepts && packet.supportConcepts.length > 0)
            ? packet.supportConcepts
            : (fallbackPlan?.supportConcepts || []),
        evidenceConcepts: (packet.evidenceConcepts && packet.evidenceConcepts.length > 0)
            ? packet.evidenceConcepts
            : (fallbackPlan?.evidenceConcepts || []),
        requiredConcepts: (packet.requiredConcepts && packet.requiredConcepts.length > 0)
            ? packet.requiredConcepts
            : (fallbackPlan?.requiredConcepts || fallbackPlan?.mustConcepts || []),
        mustConcepts: (packet.requiredConcepts && packet.requiredConcepts.length > 0)
            ? packet.requiredConcepts
            : (fallbackPlan?.mustConcepts || []),
        contrastConcepts: dedupeList([
            ...(fallbackPlan?.contrastConcepts || []),
            ...inferPacketContrastConcepts(packet),
        ]),
        negativeConcepts: dedupeList([
            ...(fallbackPlan?.negativeConcepts || []),
            ...(packet?.negativeConcepts || []),
        ]),
        embeddingQuery: packet?.searchSeedText
            || fallbackPlan?.embeddingQuery
            || dedupeList(packet?.requiredConcepts || []).join(' '),
        searchClauses: (fallbackPlan?.searchClauses || fallbackPlan?.candidateQueries || []).slice(0, 6),
        candidateQueries: (fallbackPlan?.candidateQueries || fallbackPlan?.searchClauses || []).slice(0, 6),
        searchQuery: packet?.searchSeedText || fallbackPlan?.searchQuery,
        initialKeyword: packet?.searchSeedText || fallbackPlan?.initialKeyword,
        primaryBirimCodes: dedupeBirimCodes([
            ...(packet?.primaryBirimCodes || []),
            ...(fallbackPlan?.primaryBirimCodes || []),
        ], 6),
        secondaryBirimCodes: dedupeBirimCodes([
            ...(packet?.secondaryBirimCodes || []),
            ...(fallbackPlan?.secondaryBirimCodes || []),
        ], 8),
        suggestedCourt: fallbackPlan?.suggestedCourt,
    };
};

const buildAgenticAugmentedSkillPlan = (basePlan = null, signalPlan = null) => {
    if (!signalPlan) return basePlan;

    return {
        ...(basePlan || {}),
        primaryDomain: signalPlan.primaryDomain || basePlan?.primaryDomain,
        retrievalConcepts: dedupeList([
            ...(signalPlan.mustConcepts || []),
            ...(signalPlan.retrievalConcepts || []),
            ...(basePlan?.retrievalConcepts || []),
        ]).slice(0, 12),
        supportConcepts: dedupeList([
            ...(signalPlan.supportConcepts || []),
            ...(basePlan?.supportConcepts || []),
        ]).slice(0, 12),
        evidenceConcepts: dedupeList([
            ...(signalPlan.evidenceConcepts || []),
            ...(basePlan?.evidenceConcepts || []),
        ]).slice(0, 10),
        negativeConcepts: dedupeList([
            ...(basePlan?.negativeConcepts || []),
            ...(signalPlan.negativeConcepts || []),
        ]).slice(0, 10),
        searchClauses: dedupeList([
            ...(signalPlan.searchClauses || []),
            ...(basePlan?.searchClauses || []),
            ...(basePlan?.candidateQueries || []),
        ]).slice(0, 8),
        candidateQueries: dedupeList([
            ...(signalPlan.candidateQueries || []),
            ...(basePlan?.candidateQueries || []),
            ...(basePlan?.searchClauses || []),
        ]).slice(0, 8),
        requiredConcepts: dedupeList([
            ...(signalPlan.requiredConcepts || signalPlan.mustConcepts || []),
            ...(basePlan?.requiredConcepts || basePlan?.mustConcepts || []),
        ]).slice(0, 6),
        mustConcepts: dedupeList([
            ...(signalPlan.mustConcepts || []),
            ...(basePlan?.mustConcepts || []),
        ]).slice(0, 6),
        contrastConcepts: dedupeList([
            ...(signalPlan.contrastConcepts || []),
            ...(basePlan?.contrastConcepts || []),
        ]).slice(0, 6),
        embeddingQuery: String(
            signalPlan.embeddingQuery
            || basePlan?.embeddingQuery
            || dedupeList([
                ...(signalPlan.requiredConcepts || signalPlan.mustConcepts || []),
                ...(basePlan?.requiredConcepts || basePlan?.mustConcepts || []),
            ]).join(' ')
        ).trim() || undefined,
        semanticSignalDiagnostics: signalPlan.diagnostics || null,
    };
};

const resolvePacketDrivenRouting = ({
    source = 'all',
    filters = {},
    packet = null,
} = {}) => {
    const effectiveFilters = { ...(filters || {}) };
    let effectiveSource = normalizeSource(source);

    if (!packet) {
        return {
            source: effectiveSource,
            filters: effectiveFilters,
        };
    }

    if (effectiveSource === 'all' && packet.preferredSource === 'danistay') {
        effectiveSource = 'danistay';
    } else if (effectiveSource === 'all' && packet.preferredSource === 'yargitay') {
        effectiveSource = 'yargitay';
    } else if (effectiveSource === 'all' && packet.preferredSource === 'bam') {
        effectiveFilters.searchArea = 'bam';
    }

    return {
        source: effectiveSource,
        filters: effectiveFilters,
    };
};

const hasExplicitRoutingIntent = ({
    source = 'all',
    filters = {},
    rawQuery = '',
    keyword = '',
} = {}) => {
    const normalizedSource = normalizeSource(source);
    const normalizedSearchArea = normalizeSearchArea(filters?.searchArea || 'auto');
    return Boolean(
        normalizedSource !== 'all'
        || normalizedSearchArea !== 'auto'
        || String(filters?.birimAdi || '').trim()
        || (Array.isArray(filters?.birimAdiCandidates) && filters.birimAdiCandidates.length > 0)
        || extractBirimCodesFromCourtHint(rawQuery).length > 0
        || extractBirimCodesFromCourtHint(keyword).length > 0
    );
};

Object.entries(DOMAIN_SUBSTANTIVE_SIGNAL_EXPANSIONS).forEach(([domainId, additions]) => {
    DOMAIN_SUBSTANTIVE_SIGNAL_MAP[domainId] = mergeSignalEntries(DOMAIN_SUBSTANTIVE_SIGNAL_MAP[domainId], additions, 48);
});

const dedupeResultsByIdentity = (results = []) => {
    const ordered = [];
    const seen = new Set();

    for (const result of Array.isArray(results) ? results : []) {
        const identity = String(
            result?.documentId
            || `${result?.title || ''}|${result?.esasNo || ''}|${result?.kararNo || ''}|${result?.tarih || ''}`
        ).trim();

        if (!identity || seen.has(identity)) continue;
        seen.add(identity);
        ordered.push(result);
    }

    return ordered;
};

const extractTextFromParts = (parts = []) =>
    (Array.isArray(parts) ? parts : [])
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .filter(Boolean);

const extractGeminiResponseText = (response = {}) => {
    const candidateParts = (Array.isArray(response?.candidates) ? response.candidates : [])
        .flatMap((candidate) => extractTextFromParts(candidate?.content?.parts));
    if (candidateParts.length > 0) return candidateParts.join('');

    const contentParts = extractTextFromParts(response?.content?.parts);
    if (contentParts.length > 0) return contentParts.join('');

    if (typeof response?.text === 'string') return response.text;
    if (typeof response?.outputText === 'string') return response.outputText;
    return '';
};

const extractJsonFragment = (value = '') => {
    const text = String(value || '').trim();
    if (!text) return '';

    const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    const unfenced = fencedMatch?.[1]?.trim() || text;
    const firstBrace = unfenced.indexOf('{');
    const lastBrace = unfenced.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        return unfenced.slice(firstBrace, lastBrace + 1);
    }
    return unfenced;
};

const safeJsonParse = (value = '') => {
    const rawValue = String(value || '').trim();
    const candidates = [rawValue, extractJsonFragment(rawValue)].filter(Boolean);
    for (const candidate of candidates) {
        try {
            return JSON.parse(candidate);
        } catch {
            continue;
        }
    }
    return null;
};

const buildKarakaziKeywordPrompt = () => [
    'Sen bir hukuk araştırma asistanısın.',
    'Aşağıdaki metinden karar aramada kullanılacak 5 kısa anahtar kelime çıkar.',
    'Çıktı sadece JSON olacak.',
    'Şema: { "keywords": ["kısa anahtar 1", "kısa anahtar 2"] }',
    'Kurallar:',
    '- Sadece kısa anahtar kelimeler (en fazla 4-5 kelime).',
    '- Olay anlatımını veya uzun cümleleri tekrar etme.',
    '- Hukuki çekirdeği ve delil tiplerini yakala.',
].join('\n');

const buildExactPhraseQuery = (value = '') => {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    return normalized ? `"${normalized}"` : '';
};

const buildPlusJoinedQuery = (parts = []) =>
    (Array.isArray(parts) ? parts : [])
        .map((part) => String(part || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .map((part) => `"${part}"`)
        .join('+');

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const buildKarakaziStyleQueryCandidates = ({ keywords = [] } = {}) => {
    const keywordSet = dedupeList(keywords, 6);
    const generalCore = keywordSet.slice(0, 4);
    return dedupeList([
        ...keywordSet.map((keyword) => buildExactPhraseQuery(keyword)),
        buildPlusJoinedQuery(generalCore),
        buildPlusJoinedQuery(keywordSet.slice(0, 3)),
        buildPlusJoinedQuery(keywordSet.slice(0, 2)),
        ...generalCore.slice(0, 3),
    ].filter(Boolean), 8);
};

const deriveRemoteKarakaziUrl = () => {
    const explicit = String(
        process.env.KARAKAZI_REMOTE_URL
        || process.env.YARGI_MCP_KARAKAZI_URL
        || ''
    ).trim();
    if (explicit) return explicit;

    const mcpUrl = String(process.env.YARGI_MCP_URL || '').trim();
    if (!mcpUrl || /127\.0\.0\.1|localhost/i.test(mcpUrl)) return '';
    if (/yargimcp\.fastmcp\.app/i.test(mcpUrl)) {
        return `${DEFAULT_YARGI_MCP_CLOUD_RUN_BASE_URL}/api/karakazi-search`;
    }
    return mcpUrl
        .replace(/\/mcp\/?$/i, '/api/karakazi-search')
        .replace(/([^:])\/{2,}/g, '$1/');
};

const normalizeKarakaziResultToSimpleResult = (result = {}, index = 0) => {
    const daire = String(result?.daire || result?.birimAdi || result?.mahkeme || '').trim();
    const esasNo = String(result?.esasNo || '').trim();
    const kararNo = String(result?.kararNo || '').trim();
    const documentId = String(result?.documentId || '').trim();
    const sourceUrl = String(result?.sourceUrl || result?.documentUrl || '').trim();
    const tarih = String(result?.kararTarihi || result?.tarih || '').trim();
    const summary = String(result?.summaryText || result?.snippet || result?.ozet || '').trim();
    const title = String(result?.title || [daire, esasNo ? `${esasNo} E.` : '', kararNo ? `${kararNo} K.` : ''].filter(Boolean).join(' ')).trim();
    return {
        id: documentId || `karakazi-hybrid-${index + 1}`,
        documentId: documentId || undefined,
        documentUrl: sourceUrl || undefined,
        sourceUrl: sourceUrl || undefined,
        title: title || `Karar ${index + 1}`,
        daire,
        esasNo,
        kararNo,
        tarih,
        ozet: summary,
        snippet: summary,
        summaryText: summary || undefined,
        retrievalStage: summary ? 'summary' : undefined,
        source: /dani[sş]tay/i.test(daire) ? 'danistay' : 'yargitay',
        sourceUsed: 'karakazi_hybrid',
    };
};

const fetchKarakaziHybridCandidates = async ({
    rawText = '',
    abortSignal = null,
} = {}) => {
    if (!KARAKAZI_HYBRID_ENABLED) {
        return { results: [], diagnostics: { applied: false, reason: 'hybrid_disabled' } };
    }

    const remoteUrl = deriveRemoteKarakaziUrl();
    if (!remoteUrl) {
        return { results: [], diagnostics: { applied: false, reason: 'missing_remote_url' } };
    }

    let keywords = [];
    let geminiFailureReason = '';
    try {
        const ai = getGeminiClient();
        const response = await ai.models.generateContent({
            model: KARAKAZI_HYBRID_MODEL,
            contents: [{ role: 'user', parts: [{ text: String(rawText || '').slice(0, 12000) }] }],
            config: {
                systemInstruction: buildKarakaziKeywordPrompt(),
                temperature: 0.2,
            },
        });
        const raw = extractGeminiResponseText(response);
        const parsed = safeJsonParse(raw);
        keywords = dedupeList(parsed?.keywords || [], 5);
    } catch (error) {
        geminiFailureReason = String(error?.message || error || 'gemini_keyword_failed');
    }

    const fallbackKeywords = dedupePhraseChunks(extractOperatorPhraseChunks(rawText), 5);
    let queryCandidates = buildKarakaziStyleQueryCandidates({ keywords });
    if (queryCandidates.length === 0) {
        queryCandidates = dedupeList([
            ...buildRawPhraseFirstVariants({ rawText }),
            ...buildKarakaziStyleQueryCandidates({ keywords: fallbackKeywords }),
        ]).slice(0, 8);
        if (keywords.length === 0) keywords = fallbackKeywords;
    }
    const query = queryCandidates[0] || '';
    if (!query) {
        return {
            results: [],
            diagnostics: {
                applied: false,
                reason: geminiFailureReason || 'empty_karakazi_query',
                keywords,
            },
        };
    }

    let payload = {};
    let lastStatus = 0;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            const remoteResponse = await fetch(remoteUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    query,
                    queries: queryCandidates,
                    limit: KARAKAZI_HYBRID_RESULT_LIMIT,
                    fetchDocuments: false,
                    debug: false,
                }),
                signal: abortSignal || undefined,
            });

            lastStatus = Number(remoteResponse.status || 0);
            if (!remoteResponse.ok) {
                if ([500, 502, 503, 504].includes(lastStatus) && attempt < 2) {
                    await sleep(400 * (attempt + 1));
                    continue;
                }
                throw new Error(`karakazi_hybrid_http_${remoteResponse.status}`);
            }

            payload = await remoteResponse.json().catch(() => ({}));
            lastError = null;
            break;
        } catch (error) {
            lastError = error;
            if (attempt < 2) {
                await sleep(400 * (attempt + 1));
                continue;
            }
        }
    }

    if (lastError) {
        if (lastStatus) throw new Error(`karakazi_hybrid_http_${lastStatus}`);
        throw lastError;
    }

    const results = (Array.isArray(payload?.results) ? payload.results : [])
        .map((result, index) => normalizeKarakaziResultToSimpleResult(result, index));

    return {
        results,
        diagnostics: {
            applied: true,
            source: 'karakazi_hybrid',
            keywords,
            query,
            queryCandidates,
            geminiFallbackUsed: Boolean(geminiFailureReason),
            geminiFailureReason: geminiFailureReason || null,
            count: results.length,
        },
    };
};

const createTimeoutError = (message, code) => {
    const error = new Error(message);
    error.code = code;
    return error;
};

const resolveSimpleBedestenProvider = () => 'http';

const clampRelevanceScore = (value = 0) => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));

const extractDecisionYear = (value = '') => {
    const text = String(value || '').trim();
    if (!text) return null;
    const directMatch = text.match(/(?:19|20|21|22|30|40|50|60)\d{2}/g);
    if (Array.isArray(directMatch) && directMatch.length > 0) {
        const year = Number(directMatch[directMatch.length - 1]);
        return Number.isFinite(year) ? year : null;
    }
    const dottedMatch = text.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
    if (!dottedMatch) return null;
    const year = Number(dottedMatch[3]);
    return Number.isFinite(year) ? year : null;
};

const getRecencyBonus = (value = '') => {
    const year = extractDecisionYear(value);
    if (!Number.isFinite(year)) return 0;

    const currentYear = new Date().getFullYear();
    const age = Math.max(0, currentYear - year);

    if (age <= 0) return 10;
    if (age === 1) return 9;
    if (age === 2) return 7;
    if (age === 3) return 5;
    if (age === 4) return 3;
    if (age === 5) return 2;
    if (age <= 8) return 1;
    return 0;
};

const getEvidenceFreshnessBonus = (value = '') => {
    const year = extractDecisionYear(value);
    if (!Number.isFinite(year)) return 0;

    const currentYear = new Date().getFullYear();
    const age = Math.max(0, currentYear - year);

    if (age <= 1) return 95;
    if (age === 2) return 85;
    if (age === 3) return 75;
    if (age === 4) return 65;
    if (age === 5) return 50;
    if (age <= 8) return 30;
    if (age <= 12) return 15;
    return 0;
};

const computeResultFactPatternAssessment = (result = {}) => {
    const factPatternHits = dedupeList([
        ...(Array.isArray(result?.contentMatchedFactPattern) ? result.contentMatchedFactPattern : []),
        ...(Array.isArray(result?.matchedEvidenceConcepts) ? result.matchedEvidenceConcepts : []),
    ]).slice(0, 8);
    const supportHits = dedupeList(Array.isArray(result?.matchedSupportConcepts) ? result.matchedSupportConcepts : []).slice(0, 6);
    const requiredHits = dedupeList(Array.isArray(result?.matchedRequiredConcepts) ? result.matchedRequiredConcepts : []).slice(0, 6);
    const proceduralHits = dedupeList(Array.isArray(result?.contentProceduralHits) ? result.contentProceduralHits : []).slice(0, 6);

    let score = (factPatternHits.length * 22)
        + (supportHits.length * 8)
        + (requiredHits.length * 4)
        - (proceduralHits.length * 14);

    if (factPatternHits.length >= 2) score += 18;
    if (factPatternHits.length >= 4) score += 12;
    if (factPatternHits.length === 0 && proceduralHits.length >= 2) score -= 28;
    if (String(result?.summaryText || result?.ozet || result?.snippet || '').trim()) {
        score += 6;
    } else {
        score -= 6;
    }

    return {
        hitCount: factPatternHits.length,
        hits: factPatternHits,
        supportHits,
        proceduralHits,
        proceduralShellBias: proceduralHits.length >= 2 && factPatternHits.length === 0,
        score: clampRelevanceScore(score),
    };
};

const computeSimpleResultRelevanceScore = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    subdomain = '',
    targetSources = [],
    targetBirimCodes = [],
} = {}) => {
    const semanticHaystack = normalizeText([
        result?.source,
        result?.daire,
        result?.title,
        result?.summaryText,
        result?.ozet,
        result?.snippet,
        result?.selectionReason,
    ].filter(Boolean).join(' '));
    const factPatternAssessment = computeResultFactPatternAssessment(result);
    const birimAlignment = assessTargetBirimAlignment({
        result,
        targetBirimCodes,
        primaryDomain,
        subdomain,
    });
    const expectedDanistay = ['idare', 'vergi'].includes(primaryDomain);
    const queryCore = Array.isArray(result?.contentMatchedQueryCore) ? result.contentMatchedQueryCore.length : 0;
    const queryTokens = Array.isArray(result?.contentMatchedQueryTokens) ? result.contentMatchedQueryTokens.length : 0;
    const must = Array.isArray(result?.matchedMustConcepts) ? result.matchedMustConcepts.length : 0;
    const contrast = Array.isArray(result?.matchedContrastConcepts) ? result.matchedContrastConcepts.length : 0;
    const required = Array.isArray(result?.matchedRequiredConcepts) ? result.matchedRequiredConcepts.length : 0;
    const substantive = Array.isArray(result?.contentMatchedSubstantive) ? result.contentMatchedSubstantive.length : 0;
    const evidence = Array.isArray(result?.matchedEvidenceConcepts) ? result.matchedEvidenceConcepts.length : 0;
    const negative = Array.isArray(result?.matchedNegativeConcepts) ? result.matchedNegativeConcepts.length : 0;
    const procedural = Array.isArray(result?.contentProceduralHits) ? result.contentProceduralHits.length : 0;
    const contentScore = Number(result?.contentScore || 0);

    let score = 46;

    if (expectedDanistay) {
        score += result?.source === 'danistay' ? 10 : -18;
    } else {
        score += result?.source === 'danistay' ? -12 : 10;
    }

    if (queryCore > 0) {
        score += 16 + (queryCore * 10);
    } else if (queryTokens >= 2) {
        score += 8;
    } else {
        score -= 26;
    }

    if (must > 0) {
        score += 14 + (must * 9);
    } else if (contrast > 0) {
        score -= Math.min(24, 10 + (contrast * 6));
    }

    if (required > 0 || substantive > 0) {
        score += 18 + (required * 7) + (substantive * 4);
    } else if (contentScore > 0) {
        score += 8;
    } else {
        score -= 10;
    }

    if (contentScore >= 450) score += 20;
    else if (contentScore >= 250) score += 14;
    else if (contentScore >= 120) score += 8;
    else if (contentScore > 0) score += 4;

    if (factPatternAssessment.hitCount > 0) {
        score += 10 + Math.min(14, factPatternAssessment.hitCount * 4);
    } else if (procedural > 0) {
        score -= 16;
    }

    if (evidence > 0) score += Math.min(8, evidence * 3);
    if (negative > 0) score -= Math.min(20, negative * 7);
    if (procedural > Math.max(1, substantive)) score -= 18;
    if (factPatternAssessment.proceduralShellBias) score -= 20;
    if (birimAlignment.matched) {
        score += Math.max(16, 28 - (birimAlignment.matchRank * 6));
    } else if (birimAlignment.sameFamilyMismatch) {
        score -= 56;
    }

    if (String(result?.selectionReason || '').trim()) score += 6;
    if (String(result?.ozet || result?.snippet || '').trim()) score += 6;
    else score -= 8;
    if (semanticHaystack.includes('hukuk genel kurulu') || semanticHaystack.includes('ceza genel kurulu')) {
        score -= ['gayrimenkul', 'miras', 'is_hukuku', 'borclar', 'tuketici', 'ticaret', 'aile', 'icra'].includes(primaryDomain)
            ? 40
            : 18;
    }

    score += getRecencyBonus(result?.tarih || result?.kararTarihi || result?.kararTarihiStr || result?.decisionDate || '');

    if (primaryDomain === 'ceza') {
        if (semanticHaystack.includes('uyusturucu madde ticareti') || semanticHaystack.includes('tck 188')) score += 22;
        if (semanticHaystack.includes('kullanici tanik') || semanticHaystack.includes('materyal mukayese') || semanticHaystack.includes('hassas terazi')) score += 14;
        if (semanticHaystack.includes('silahla ates etme') || semanticHaystack.includes('meskun mahal')) score += 14;
        if (semanticHaystack.includes('kullanmak icin bulundurma') || semanticHaystack.includes('tck 191')) score -= 18;
    }

    if (primaryDomain === 'aile') {
        if (semanticHaystack.includes('aile mahkemesi')) score += 18;
        if (semanticHaystack.includes('bosanma') || semanticHaystack.includes('velayet') || semanticHaystack.includes('nafaka')) score += 18;
        if (semanticHaystack.includes('6284') || semanticHaystack.includes('uzaklastirma') || semanticHaystack.includes('zorlama hapsi')) score += 18;
        if (semanticHaystack.includes('evlilik birliginin sarsilmasi') || semanticHaystack.includes('siddetli gecimsizlik') || semanticHaystack.includes('cocugun ustun yarari')) score += 14;
    }

    if (primaryDomain === 'is_hukuku') {
        if (semanticHaystack.includes('ise iade') || semanticHaystack.includes('gecersiz fesih')) score += 22;
        if (semanticHaystack.includes('savunma') || semanticHaystack.includes('son care') || semanticHaystack.includes('performans')) score += 14;
        if (semanticHaystack.includes('hizmet tespiti') || semanticHaystack.includes('sgk')) score += 18;
        if (semanticHaystack.includes('is mahkemesi') || semanticHaystack.includes('is sozlesmesi')) score += 12;
    }

    if (primaryDomain === 'borclar') {
        if (semanticHaystack.includes('kira') || semanticHaystack.includes('tbk 315') || semanticHaystack.includes('temerrut')) score += 14;
        if (semanticHaystack.includes('arsa payi karsiligi insaat') || semanticHaystack.includes('ayipli is')) score += 22;
        if (semanticHaystack.includes('yuklenici') || semanticHaystack.includes('eksik ifa') || semanticHaystack.includes('gec teslim')) score += 14;
    }

    if (primaryDomain === 'ticaret') {
        if (semanticHaystack.includes('genel kurul') || semanticHaystack.includes('anonim sirket') || semanticHaystack.includes('limited sirket')) score += 14;
        if (semanticHaystack.includes('marka') || semanticHaystack.includes('iltibas') || semanticHaystack.includes('haksiz rekabet')) score += 12;
    }

    if (primaryDomain === 'tuketici') {
        if (semanticHaystack.includes('tuketici') || semanticHaystack.includes('ayipli arac') || semanticHaystack.includes('ayipli mal')) score += 14;
    }

    if (primaryDomain === 'idare') {
        if (semanticHaystack.includes('imar') || semanticHaystack.includes('yikim') || semanticHaystack.includes('idari islem iptali')) score += 16;
        if (semanticHaystack.includes('danistay')) score += 10;
    }

    if (primaryDomain === 'vergi') {
        if (semanticHaystack.includes('vergi') || semanticHaystack.includes('vergi mahkemesi')) score += 14;
        if (semanticHaystack.includes('tarhiyat') || semanticHaystack.includes('tarhiyatin iptali') || semanticHaystack.includes('vergi ziyai')) score += 18;
        if (semanticHaystack.includes('sahte fatura') || semanticHaystack.includes('sahte belge') || semanticHaystack.includes('muhteviyati itibariyla yaniltici belge')) score += 18;
        if (semanticHaystack.includes('danistay') || semanticHaystack.includes('vergi dava daireleri kurulu')) score += 14;
    }

    if (Array.isArray(targetSources) && targetSources.length > 0) score += 2;

    let scoreCap = 100;
    if (targetBirimCodes.length > 0) {
        if (birimAlignment.sameFamilyMismatch) scoreCap = 84;
        else if (!birimAlignment.matched) scoreCap = 92;
    }
    if (factPatternAssessment.proceduralShellBias) {
        scoreCap = Math.min(scoreCap, 76);
    } else if (factPatternAssessment.hitCount === 0 && procedural > Math.max(1, substantive)) {
        scoreCap = Math.min(scoreCap, 82);
    } else if (factPatternAssessment.hitCount <= 1 && procedural >= 3) {
        scoreCap = Math.min(scoreCap, 88);
    }

    return Math.min(scoreCap, clampRelevanceScore(score));
};

const countResultList = (value) => Array.isArray(value) ? value.length : 0;

const computeEvidenceSpanScore = (result = {}) => {
    const queryCore = countResultList(result?.contentMatchedQueryCore);
    const must = countResultList(result?.matchedMustConcepts);
    const required = countResultList(result?.matchedRequiredConcepts);
    const substantive = countResultList(result?.contentMatchedSubstantive);
    const evidence = countResultList(result?.matchedEvidenceConcepts || result?.contentMatchedEvidence);
    const factPattern = countResultList(result?.contentMatchedFactPattern);
    const negative = countResultList(result?.matchedNegativeConcepts);
    const procedural = countResultList(result?.contentProceduralHits);

    let score = (queryCore * 18)
        + (must * 34)
        + (required * 22)
        + (substantive * 14)
        + (evidence * 22)
        + (factPattern * 26)
        - (negative * 20)
        - (procedural * 14);

    if (must >= 2) score += 40;
    if (required >= 2) score += 26;
    if (evidence >= 2 || factPattern >= 2) score += 28;
    if (queryCore > 0 && (must > 0 || required > 0)) score += 18;
    if (procedural > 0 && must === 0 && factPattern === 0) score -= 34;

    if (score <= 0) return score;

    const freshnessBonus = getEvidenceFreshnessBonus(
        result?.tarih || result?.kararTarihi || result?.kararTarihiStr || result?.decisionDate || ''
    );

    return Math.min(score, 620) + freshnessBonus;
};

const isResultCompatibleWithPrimaryDomain = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    targetBirimCodes = [],
    routedCourtTypes = [],
    negativeConcepts = [],
} = {}) => {
    const haystack = normalizeText([result?.daire, result?.title].filter(Boolean).join(' '));
    const semanticHaystack = normalizeText([
        result?.daire,
        result?.title,
        result?.ozet,
        result?.snippet,
        result?.summaryText,
        result?.selectionReason,
    ].filter(Boolean).join(' '));
    const contentHaystack = normalizeText([
        result?.daire,
        result?.title,
        result?.ozet,
        result?.snippet,
        result?.summaryText,
    ].filter(Boolean).join(' '));
    const isKarakaziHybrid = result?.sourceUsed === 'karakazi_hybrid';
    if (!haystack && !semanticHaystack) return true;

    const normalizedNegativeConcepts = dedupePhraseChunks(
        Array.isArray(negativeConcepts) ? negativeConcepts : [],
        14
    )
        .map((item) => normalizeText(item))
        .filter(Boolean);

    const hasTargetBirimMatch = targetBirimCodes.some((code) =>
        getBirimCodeMarkers(code)
            .map((item) => normalizeText(item))
            .some((marker) => marker && haystack.includes(marker))
    );

    if (Array.isArray(routedCourtTypes) && routedCourtTypes.includes('DANISTAYKARAR')) {
        if (haystack.includes('hukuk dairesi') || haystack.includes('ceza dairesi')) return false;
    }

    if (Array.isArray(routedCourtTypes) && routedCourtTypes.includes('YARGITAYKARARI')) {
        if (haystack.includes('danistay')) return false;
    }

    if (isKarakaziHybrid) {
        const hybridPositiveSignalMap = {
            aile: ['bosanma', 'velayet', 'nafaka', '6284', 'evlilik', 'kusur', 'kisisel iliski', 'mal rejimi'],
            gayrimenkul: ['tapu', 'tescil', 'ortakligin giderilmesi', 'aynen taksim', 'ecrimisil', 'elatmanin onlenmesi', 'muris muvazaasi', 'haksiz isgal'],
            miras: ['miras', 'tenkis', 'sakli pay', 'vasiyetname', 'tereke', 'mirasin reddi', 'reddi miras', 'veraset', 'muris muvazaasi'],
            is_hukuku: ['ise iade', 'gecersiz fesih', 'is mahkemesi', 'is sozlesmesi', 'performans', 'savunma', 'fazla mesai', 'hizmet tespiti', 'is kazasi'],
            ticaret: ['genel kurul', 'anonim sirket', 'limited sirket', 'marka', 'haksiz rekabet', 'cek', 'menfi tespit'],
            tuketici: ['tuketici', 'ayipli', 'konut', 'gec teslim', 'mesafeli satis'],
            icra: ['itirazin iptali', 'menfi tespit', 'takip', 'icra', 'haciz'],
            borclar: ['kira', 'temerrut', 'arsa payi', 'eksik ifa', 'sebepsiz zenginlesme'],
            anayasa: ['anayasa mahkemesi', 'ifade ozgurlugu', 'makul sure', 'adil yargilanma'],
            idare: ['idari islem', 'imar', 'yikim', 'iptal'],
            vergi: ['vergi', 'tarh', 'ceza ihbarnamesi', 'uzlasma'],
        };
        const hybridNegativeSignalMap = {
            aile: ['ceza dairesi', 'ceza genel kurulu', 'danistay', 'vergi dava daireleri kurulu'],
            gayrimenkul: ['ceza dairesi', 'ceza genel kurulu', 'danistay', 'nafaka', 'velayet'],
            miras: ['ceza dairesi', 'ceza genel kurulu', 'danistay', 'nafaka', 'velayet'],
            is_hukuku: ['ceza dairesi', 'ceza genel kurulu', 'danistay'],
            ticaret: ['ceza dairesi', 'ceza genel kurulu', 'danistay'],
            tuketici: ['ceza dairesi', 'ceza genel kurulu', 'danistay'],
            icra: ['ceza dairesi', 'ceza genel kurulu', 'danistay'],
            borclar: ['ceza dairesi', 'ceza genel kurulu', 'danistay'],
            anayasa: ['hukuk dairesi', 'ceza dairesi', 'danistay'],
            idare: ['hukuk dairesi', 'ceza dairesi'],
            vergi: ['hukuk dairesi', 'ceza dairesi'],
        };
        const positiveSignals = hybridPositiveSignalMap[primaryDomain] || [];
        const negativeSignals = hybridNegativeSignalMap[primaryDomain] || [];
        const positiveHitCount = positiveSignals.filter((signal) => semanticHaystack.includes(signal)).length;
        const hasHardNegative = negativeSignals.some((signal) => haystack.includes(signal) || semanticHaystack.includes(signal));

        if (hasHardNegative && positiveHitCount === 0) return false;
        if (positiveHitCount >= 1) return true;
    }

    if (primaryDomain === 'ceza') {
        if (
            haystack.includes('hukuk dairesi')
            || haystack.includes('hukuk genel kurulu')
            || haystack.includes('idari dava dairesi')
            || haystack.includes('vergi dava daireleri kurulu')
        ) return false;

        if (targetBirimCodes.length > 0 && !hasTargetBirimMatch && haystack.includes('hukuk')) return false;
    }

    if (primaryDomain === 'hukuk' || primaryDomain === 'is_hukuku' || primaryDomain === 'aile' || primaryDomain === 'ticaret' || primaryDomain === 'icra') {
        if (
            haystack.includes('ceza dairesi')
            || haystack.includes('ceza genel kurulu')
            || haystack.includes('idari dava dairesi')
            || haystack.includes('vergi dava daireleri kurulu')
        ) return false;
    }

    if (
        primaryDomain === 'icra'
        && semanticHaystack
        && normalizedNegativeConcepts.some((phrase) => phrase && semanticHaystack.includes(phrase))
    ) return false;

    if (primaryDomain === 'idare' || primaryDomain === 'vergi') {
        if (
            haystack.includes('hukuk dairesi')
            || haystack.includes('hukuk genel kurulu')
            || haystack.includes('ceza dairesi')
            || haystack.includes('ceza genel kurulu')
        ) return false;
    }

    if (primaryDomain === 'anayasa') {
        return result?.source === 'anayasa' || haystack.includes('anayasa mahkemesi');
    }

    if (primaryDomain === 'aile') {
        const positiveSignals = ['bosanma', 'velayet', 'nafaka', '6284', 'evlilik', 'kusur', 'kisisel iliski', 'mal rejimi'];
        if (haystack.includes('ceza dairesi') || haystack.includes('ceza genel kurulu') || haystack.includes('danistay')) return false;
        return hasTargetBirimMatch || positiveSignals.some((signal) => semanticHaystack.includes(signal));
    }

    if (primaryDomain === 'gayrimenkul') {
        const positiveSignals = ['tapu', 'tescil', 'ortakligin giderilmesi', 'aynen taksim', 'ecrimisil', 'elatmanin onlenmesi', 'muris muvazaasi'];
        if (
            haystack.includes('ceza dairesi')
            || haystack.includes('ceza genel kurulu')
            || haystack.includes('danistay')
            || semanticHaystack.includes('nafaka')
            || semanticHaystack.includes('velayet')
        ) return false;
        return hasTargetBirimMatch || positiveSignals.some((signal) => semanticHaystack.includes(signal));
    }

    if (primaryDomain === 'miras') {
        const positiveSignals = ['miras', 'tenkis', 'sakli pay', 'vasiyetname', 'tereke', 'muris muvazaasi', 'veraset'];
        if (
            haystack.includes('ceza dairesi')
            || haystack.includes('ceza genel kurulu')
            || haystack.includes('danistay')
            || semanticHaystack.includes('nafaka')
            || semanticHaystack.includes('velayet')
        ) return false;
        return hasTargetBirimMatch || positiveSignals.some((signal) => semanticHaystack.includes(signal));
    }

    if (primaryDomain === 'is_hukuku') {
        const positiveSignals = [
            'ise iade',
            'gecersiz fesih',
            'is mahkemesi',
            'is sozlesmesi',
            'fazla calisma',
            'fazla mesai',
            'hizmet tespiti',
            'sgk',
            'hakli fesih',
            'kidem tazminati',
            'ihbar tazminati',
            'mobbing',
            'manevi tazminat',
            'is kazasi',
            'meslek hastaligi',
            'maluliyet',
            'surekli is goremezlik',
        ];
        if (haystack.includes('ceza dairesi') || haystack.includes('danistay')) return false;
        const hasLaborContentSignal = positiveSignals.some((signal) => contentHaystack.includes(signal));
        if (targetBirimCodes.length > 0 && !hasTargetBirimMatch && haystack.includes('hukuk dairesi') && !hasLaborContentSignal) return false;
        if (hasTargetBirimMatch) return true;
        return hasLaborContentSignal;
    }

    return true;
};

const passesHardDomainExclusionOnly = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    routedCourtTypes = [],
} = {}) => {
    const haystack = normalizeText([result?.daire, result?.title, result?.summaryText, result?.ozet, result?.snippet].filter(Boolean).join(' '));
    if (!haystack) return true;

    return !hasHardCourtFamilyMismatch({ result, primaryDomain, routedCourtTypes, haystack });
};

const hasHardCourtFamilyMismatch = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    routedCourtTypes = [],
    haystack = '',
} = {}) => {
    const normalizedHaystack = haystack || normalizeText([
        result?.daire,
        result?.title,
        result?.summaryText,
        result?.ozet,
        result?.snippet,
    ].filter(Boolean).join(' '));
    if (!normalizedHaystack) return false;

    if (Array.isArray(routedCourtTypes) && routedCourtTypes.includes('DANISTAYKARAR')) {
        return normalizedHaystack.includes('hukuk dairesi') || normalizedHaystack.includes('ceza dairesi');
    }

    if (Array.isArray(routedCourtTypes) && routedCourtTypes.includes('YARGITAYKARARI') && normalizedHaystack.includes('danistay')) {
        return true;
    }

    if (primaryDomain === 'ceza') {
        return normalizedHaystack.includes('hukuk dairesi')
            || normalizedHaystack.includes('hukuk genel kurulu')
            || normalizedHaystack.includes('idari dava dairesi')
            || normalizedHaystack.includes('vergi dava daireleri kurulu')
            || normalizedHaystack.includes('danistay');
    }

    if (['is_hukuku', 'aile', 'ticaret', 'icra', 'borclar', 'gayrimenkul', 'miras', 'tuketici'].includes(primaryDomain)) {
        return normalizedHaystack.includes('ceza dairesi')
            || normalizedHaystack.includes('ceza genel kurulu')
            || normalizedHaystack.includes('danistay');
    }

    if (primaryDomain === 'idare' || primaryDomain === 'vergi') {
        return normalizedHaystack.includes('hukuk dairesi')
            || normalizedHaystack.includes('ceza dairesi')
            || normalizedHaystack.includes('ceza genel kurulu');
    }

    return false;
};

const canUseRelaxedCompatibilityFallback = ({
    results = [],
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    routedCourtTypes = [],
} = {}) => {
    if (isLockedDomain(primaryDomain)) return false;
    return !(Array.isArray(results) ? results : []).some((result) =>
        hasHardCourtFamilyMismatch({ result, primaryDomain, routedCourtTypes })
    );
};

const passesStrictQueryPrecisionGate = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    subdomain = '',
    negativeConcepts = [],
    mustConcepts = [],
    denyConcepts = [],
    strictMatchMode = 'query_core',
} = {}) => {
    const factPatternAssessment = computeResultFactPatternAssessment(result);
    const queryPhraseSignalCount = Number(result?.queryCoreSignalCount || 0);
    const queryTokenSignalCount = Number(result?.queryTokenSignalCount || 0);
    const queryCoreHits = Array.isArray(result?.contentMatchedQueryCore) ? result.contentMatchedQueryCore.length : 0;
    const queryTokenHits = Array.isArray(result?.contentMatchedQueryTokens) ? result.contentMatchedQueryTokens.length : 0;
    const requiredHits = Array.isArray(result?.matchedRequiredConcepts) ? result.matchedRequiredConcepts.length : 0;
    const substantiveHits = Array.isArray(result?.contentMatchedSubstantive) ? result.contentMatchedSubstantive.length : 0;
    const negativeHits = Array.isArray(result?.matchedNegativeConcepts) ? result.matchedNegativeConcepts.length : 0;
    const evidenceHits = Array.isArray(result?.matchedEvidenceConcepts) ? result.matchedEvidenceConcepts.length : 0;
    const proceduralHits = Array.isArray(result?.contentProceduralHits) ? result.contentProceduralHits.length : 0;
    const contentScore = Number(result?.contentScore || 0);
    const previewHaystack = normalizeText([
        result?.title,
        result?.daire,
        result?.summaryText,
        result?.ozet,
        result?.snippet,
        ...(Array.isArray(result?.contentMatchedSubstantive) ? result.contentMatchedSubstantive : []),
        ...(Array.isArray(result?.matchedRequiredConcepts) ? result.matchedRequiredConcepts : []),
    ].filter(Boolean).join(' '));
    const matchedMustConcepts = dedupeList((Array.isArray(mustConcepts) ? mustConcepts : []).filter((item) => {
        return conceptMatchesText(previewHaystack, item);
    }));
    const matchedDenyConcepts = dedupeList([
        ...(Array.isArray(result?.matchedNegativeConcepts) ? result.matchedNegativeConcepts : []),
        ...(Array.isArray(denyConcepts) ? denyConcepts : []).filter((item) => {
            return conceptMatchesText(previewHaystack, item);
        }),
    ]);
    const supportHits = Array.isArray(result?.matchedSupportConcepts) ? result.matchedSupportConcepts.length : 0;

    if (!isResultCompatibleWithPrimaryDomain({ result, primaryDomain, negativeConcepts })) {
        return false;
    }

    if (matchedDenyConcepts.length > 0 && matchedMustConcepts.length === 0) {
        return false;
    }

    if (factPatternAssessment.proceduralShellBias) {
        return false;
    }

    if (
        proceduralHits > 0
        && factPatternAssessment.hitCount === 0
        && evidenceHits === 0
        && supportHits === 0
        && substantiveHits <= 1
        && queryCoreHits <= 1
        && queryTokenHits < 3
    ) {
        return false;
    }

    if (subdomain === 'ticaret_genel_kurul' && matchedDenyConcepts.length > 0) {
        return false;
    }

    if (
        subdomain === 'ticaret_genel_kurul'
        && (
            previewHaystack.includes('asliye hukuk mahkemesi')
            || previewHaystack.includes('tacir sifatinin bulunmadigi')
            || previewHaystack.includes('tacir sifati bulunmadigi')
            || previewHaystack.includes('cekismesiz yargi isi')
        )
    ) {
        return false;
    }

    if (
        subdomain === 'ticaret_genel_kurul'
        && negativeHits === 0
        && matchedDenyConcepts.length === 0
        && matchedMustConcepts.length > 0
        && (
            supportHits > 0
            || requiredHits > 0
            || substantiveHits >= 2
        )
        && (
            (queryCoreHits > 0 && queryTokenHits >= 2)
            || (supportHits > 0 && contentScore >= 160)
            || (requiredHits > 0 && contentScore >= 170)
        )
    ) {
        return true;
    }

    if (
        subdomain === 'ticaret_marka_iltibas'
        && negativeHits === 0
        && matchedDenyConcepts.length === 0
        && (
            matchedMustConcepts.length > 0
            || requiredHits > 0
        )
        && (
            supportHits > 0
            || substantiveHits > 0
            || queryCoreHits > 0
        )
        && (
            queryTokenHits >= 2
            || contentScore >= 150
        )
    ) {
        return true;
    }

    if (
        subdomain === 'is_hukuku_fazla_mesai'
        && negativeHits === 0
        && matchedDenyConcepts.length === 0
        && (
            matchedMustConcepts.length > 0
            || requiredHits > 0
            || supportHits > 0
            || substantiveHits > 0
        )
        && (
            queryCoreHits > 0
            || queryTokenHits >= 2
            || supportHits >= 2
            || contentScore >= 140
        )
    ) {
        return true;
    }

    if (
        String(subdomain || '').startsWith('anayasa_bireysel_basvuru')
        && result?.source === 'anayasa'
        && negativeHits === 0
        && (
            matchedMustConcepts.length > 0
            || requiredHits > 0
            || supportHits > 0
            || substantiveHits > 0
            || queryTokenHits >= 2
        )
    ) {
        return true;
    }

    if (strictMatchMode === 'must_support') {
        if (matchedMustConcepts.length === 0 && requiredHits === 0) {
            return false;
        }

        if (
            supportHits === 0
            && substantiveHits === 0
            && queryCoreHits === 0
            && queryTokenHits < 2
        ) {
            return false;
        }
    }

    if (
        (primaryDomain === 'vergi' || primaryDomain === 'idare')
        && negativeHits === 0
        && contentScore >= 220
        && (
            requiredHits >= 1
            || substantiveHits >= 2
            || queryTokenHits >= 3
        )
    ) {
        return true;
    }

    if (queryPhraseSignalCount >= 2) {
        const minimumTokenCoverage = Math.min(3, Math.max(2, Math.ceil(queryTokenSignalCount / 4)));
        return queryCoreHits >= 1
            || queryTokenHits >= minimumTokenCoverage
            || requiredHits >= 2
            || (requiredHits >= 1 && substantiveHits >= 1);
    }
    if (queryPhraseSignalCount === 1) {
        return queryCoreHits >= 1 || queryTokenHits >= 3;
    }
    if (queryTokenSignalCount >= 5) {
        return queryTokenHits >= 2;
    }

    return queryCoreHits > 0 || queryTokenHits > 0;
};

const summarizeSemanticGateRejection = (result = {}) => ({
    documentId: result?.documentId || result?.id || null,
    title: result?.title || null,
    daire: result?.daire || null,
    reason: result?.proceduralShellBias ? 'procedural_shell_bias' : 'semantic_core_mismatch',
    queryCoreSignalCount: Number(result?.queryCoreSignalCount || 0),
    queryTokenSignalCount: Number(result?.queryTokenSignalCount || 0),
    contentMatchedQueryCore: Array.isArray(result?.contentMatchedQueryCore)
        ? result.contentMatchedQueryCore.slice(0, 4)
        : [],
    contentMatchedQueryTokens: Array.isArray(result?.contentMatchedQueryTokens)
        ? result.contentMatchedQueryTokens.slice(0, 6)
        : [],
    contentScore: Number(result?.contentScore || 0),
    contentMergedScore: Number(result?.contentMergedScore || 0),
});

const applySemanticPrecisionGate = ({
    results = [],
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    subdomain = '',
    negativeConcepts = [],
    mustConcepts = [],
    denyConcepts = [],
    strictMatchMode = 'query_core',
} = {}) => {
    const baseResults = Array.isArray(results) ? results : [];
    if (baseResults.length === 0) {
        return {
            applied: false,
            results: baseResults,
            rejected: [],
            checkedCount: 0,
        };
    }

    const hasSemanticSignals = baseResults.some((result) =>
        Number(result?.queryCoreSignalCount || 0) > 0
        || Number(result?.queryTokenSignalCount || 0) > 0
        || Array.isArray(result?.contentMatchedQueryCore)
        || Array.isArray(result?.contentMatchedQueryTokens)
    );

    if (!hasSemanticSignals) {
        return {
            applied: false,
            results: baseResults,
            rejected: [],
            checkedCount: 0,
        };
    }

    const accepted = [];
    const rejected = [];

    for (const result of baseResults) {
        const supportedContrastResult =
            Array.isArray(result?.matchedContrastConcepts)
            && result.matchedContrastConcepts.length > 0
            && !result?.proceduralShellBias
            && (
                (Array.isArray(result?.contentMatchedSubstantive) && result.contentMatchedSubstantive.length > 0)
                || (Array.isArray(result?.matchedRequiredConcepts) && result.matchedRequiredConcepts.length > 0)
                || (Array.isArray(result?.contentMatchedQueryTokens) && result.contentMatchedQueryTokens.length >= 2)
            );
        const acceptedByGate = passesStrictQueryPrecisionGate({
            result,
            primaryDomain,
            subdomain,
            negativeConcepts,
            mustConcepts,
            denyConcepts,
            strictMatchMode,
        });

        if (acceptedByGate || supportedContrastResult) {
            accepted.push(result);
        } else {
            rejected.push(summarizeSemanticGateRejection(result));
        }
    }

    return {
        applied: rejected.length > 0,
        results: accepted,
        rejected,
        checkedCount: baseResults.length,
    };
};

const createRequestAbortError = () => {
    const error = new Error('client_request_aborted');
    error.code = 'REQUEST_ABORTED';
    return error;
};

const throwIfAbortRequested = (abortSignal = null) => {
    if (!abortSignal?.aborted) return;
    throw createRequestAbortError();
};

let bedestenRequestThrottleTail = Promise.resolve();
let lastBedestenRequestStartedAt = 0;
let bedestenRateLimitResumeAt = 0;
let bedestenRateLimitAttemptCount = 0;

const sleepWithAbort = (ms = 0, abortSignal = null) => {
    if (!ms || ms <= 0) return Promise.resolve();
    throwIfAbortRequested(abortSignal);

    return new Promise((resolve, reject) => {
        const handleAbort = () => {
            clearTimeout(timer);
            reject(createRequestAbortError());
        };
        const timer = setTimeout(() => {
            if (abortSignal) {
                abortSignal.removeEventListener('abort', handleAbort);
            }
            resolve();
        }, ms);

        if (abortSignal) {
            abortSignal.addEventListener('abort', handleAbort, { once: true });
        }
    });
};

const waitForBedestenRequestSlot = (abortSignal = null) => {
    if (SIMPLE_BEDESTEN_REQUEST_THROTTLE_MS <= 0 && bedestenRateLimitResumeAt <= Date.now()) {
        return Promise.resolve();
    }

    const run = bedestenRequestThrottleTail.then(async () => {
        throwIfAbortRequested(abortSignal);
        await sleepWithAbort(Math.max(0, bedestenRateLimitResumeAt - Date.now()), abortSignal);
        const waitMs = Math.max(
            0,
            lastBedestenRequestStartedAt + SIMPLE_BEDESTEN_REQUEST_THROTTLE_MS - Date.now()
        );
        await sleepWithAbort(waitMs, abortSignal);
        lastBedestenRequestStartedAt = Date.now();
    });

    bedestenRequestThrottleTail = run.catch(() => {});
    return run;
};

const getResponseHeader = (headers, name) => {
    if (!headers) return '';
    if (typeof headers.get === 'function') return headers.get(name) || headers.get(name.toLowerCase()) || '';
    return headers[name] || headers[name.toLowerCase()] || '';
};

const getBedestenRateLimitDelayMs = (error = {}, attempt = 1) => {
    const retryAfterMs = parseRetryAfterMs(
        error?.retryAfter || getResponseHeader(error?.headers, 'Retry-After')
    );
    if (retryAfterMs > 0) {
        return Math.min(Math.max(retryAfterMs, SIMPLE_BEDESTEN_REQUEST_THROTTLE_MS), SIMPLE_BEDESTEN_429_MAX_COOLDOWN_MS);
    }

    const fallbackDelay = SIMPLE_BEDESTEN_429_COOLDOWN_MS + (attempt - 1) * SIMPLE_BEDESTEN_REQUEST_THROTTLE_MS;
    return Math.min(Math.max(fallbackDelay, 700 * attempt), SIMPLE_BEDESTEN_429_MAX_COOLDOWN_MS);
};

const markBedestenRateLimited = (error = {}, attempt = 1) => {
    bedestenRateLimitAttemptCount += 1;
    const delayMs = getBedestenRateLimitDelayMs(error, attempt);
    bedestenRateLimitResumeAt = Math.max(bedestenRateLimitResumeAt, Date.now() + delayMs);
    return delayMs;
};

const isBedestenRateLimitError = (error = {}) =>
    String(error?.code || '') === 'HTTP_429'
    || /HTTP 429|too many requests|rate limit/i.test(String(error?.message || ''));

const postJsonWithTimeout = async (endpoint, body, abortSignal = null) => {
    const maxAttempts = endpoint === SEARCH_ENDPOINT ? 3 : 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        throwIfAbortRequested(abortSignal);
        await waitForBedestenRequestSlot(abortSignal);
        const controller = new AbortController();
        const handleAbort = () => controller.abort();
        const timer = setTimeout(() => controller.abort(), SIMPLE_BEDESTEN_TIMEOUT_MS);
        if (abortSignal) {
            if (abortSignal.aborted) {
                controller.abort();
            } else {
                abortSignal.addEventListener('abort', handleAbort, { once: true });
            }
        }

        try {
            const response = await fetch(`${SIMPLE_BEDESTEN_BASE_URL}${endpoint}`, {
                method: 'POST',
                headers: SIMPLE_BEDESTEN_HEADERS,
                body: JSON.stringify(body),
                signal: controller.signal,
            });

            if (!response.ok) {
                const error = new Error(`HTTP ${response.status}: ${response.statusText}`);
                error.status = response.status;
                error.code = response.status === 429 ? 'HTTP_429' : 'HTTP_FETCH_FAILED';
                error.headers = response.headers;
                error.retryAfter = getResponseHeader(response.headers, 'Retry-After');
                throw error;
            }

            const payload = await response.json();
            if (
                endpoint === SEARCH_ENDPOINT
                && String(process.env.LEGAL_BEDESTEN_LOG_ONCE || '').trim() === 'true'
            ) {
                process.env.LEGAL_BEDESTEN_LOG_ONCE = 'false';
                console.log('[BEDESTEN_DEBUG] request_payload', JSON.stringify(body, null, 2));
                console.log('[BEDESTEN_DEBUG] response_payload', JSON.stringify(payload, null, 2));
            }
            return payload;
        } catch (error) {
            if (String(error?.name || '').toLowerCase() === 'aborterror') {
                if (abortSignal?.aborted) {
                    throw createRequestAbortError();
                }
                throw createTimeoutError('simple_bedesten_timeout', 'simple_bedesten_timeout');
            }

            const isRateLimited = isBedestenRateLimitError(error);
            const shouldRetry = SIMPLE_BEDESTEN_429_INTERNAL_RETRY_ENABLED
                && attempt < maxAttempts
                && isRateLimited;
            if (!shouldRetry) {
                if (isRateLimited) markBedestenRateLimited(error, attempt);
                throw error;
            }

            const retryDelayMs = markBedestenRateLimited(error, attempt);
            console.warn(`[LEGAL_SEARCH] Bedesten 429 retry cooldown attempt=${attempt}/${maxAttempts} delay=${retryDelayMs}ms`);
            await sleepWithAbort(retryDelayMs, abortSignal);
        } finally {
            clearTimeout(timer);
            if (abortSignal) {
                abortSignal.removeEventListener('abort', handleAbort);
            }
        }
    }

    throw new Error('simple_bedesten_retry_exhausted');
};

const fetchTextWithTimeout = async (url, abortSignal = null) => {
    throwIfAbortRequested(abortSignal);
    const controller = new AbortController();
    const handleAbort = () => controller.abort();
    const timer = setTimeout(() => controller.abort(), SIMPLE_BEDESTEN_TIMEOUT_MS);
    if (abortSignal) {
        if (abortSignal.aborted) {
            controller.abort();
        } else {
            abortSignal.addEventListener('abort', handleAbort, { once: true });
        }
    }

    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'User-Agent': SIMPLE_BEDESTEN_HEADERS['User-Agent'],
                'Accept-Language': SIMPLE_BEDESTEN_HEADERS['Accept-Language'],
            },
            signal: controller.signal,
        });

        if (!response.ok) {
            const error = new Error(`HTTP ${response.status}: ${response.statusText}`);
            error.status = response.status;
            error.code = response.status === 429 ? 'HTTP_429' : 'HTTP_FETCH_FAILED';
            error.headers = response.headers;
            error.retryAfter = getResponseHeader(response.headers, 'Retry-After');
            if (response.status === 429) {
                markBedestenRateLimited(error, 1);
            }
            throw error;
        }

        return await response.text();
    } catch (error) {
        if (String(error?.name || '').toLowerCase() === 'aborterror') {
            if (abortSignal?.aborted) {
                throw createRequestAbortError();
            }
            throw createTimeoutError('simple_http_timeout', 'simple_http_timeout');
        }
        throw error;
    } finally {
        clearTimeout(timer);
        if (abortSignal) {
            abortSignal.removeEventListener('abort', handleAbort);
        }
    }
};

const fetchTextViaPowerShell = async (url, abortSignal = null) => {
    throwIfAbortRequested(abortSignal);
    if (process.platform !== 'win32') {
        const error = new Error('powershell_fetch_unsupported');
        error.code = 'POWERSHELL_FETCH_UNSUPPORTED';
        throw error;
    }

    const timeoutSec = Math.max(5, Math.ceil(SIMPLE_BEDESTEN_TIMEOUT_MS / 1000));
    const escapedUrl = String(url || '').replace(/'/g, "''");
    const userAgent = String(SIMPLE_BEDESTEN_HEADERS['User-Agent'] || 'Mozilla/5.0').replace(/'/g, "''");
    const acceptLanguage = String(SIMPLE_BEDESTEN_HEADERS['Accept-Language'] || 'tr-TR,tr;q=0.9').replace(/'/g, "''");
    const command = [
        "$ProgressPreference='SilentlyContinue'",
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
        `$resp = Invoke-WebRequest -Uri '${escapedUrl}' -UseBasicParsing -Headers @{ 'User-Agent'='${userAgent}'; 'Accept-Language'='${acceptLanguage}' } -MaximumRedirection 5 -TimeoutSec ${timeoutSec}`,
        'Write-Output $resp.Content',
    ].join('; ');

    try {
        const { stdout } = await execFileAsync(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
            { timeout: SIMPLE_BEDESTEN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }
        );
        const text = String(stdout || '');
        if (!text.trim()) {
            const error = new Error('empty_powershell_fetch_output');
            error.code = 'HTTP_FETCH_FAILED';
            throw error;
        }
        return text;
    } catch (error) {
        if (abortSignal?.aborted) {
            throw createRequestAbortError();
        }
        if (String(error?.code || '').toLowerCase() === 'aborterror') {
            throw createTimeoutError('simple_http_timeout', 'simple_http_timeout');
        }
        throw error;
    }
};

const normalizeSource = (value = 'all') => {
    const normalized = String(value || 'all').trim().toLocaleLowerCase('tr-TR');
    return normalized || 'all';
};

const normalizeSearchArea = (value = 'auto') =>
    String(value || 'auto').trim().toLocaleLowerCase('tr-TR');

const normalizeBirimCode = (value = '') =>
    String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').trim();

const extractBirimCodesFromCourtHint = (value = '') => {
    const normalized = String(value || '')
        .toLocaleLowerCase('tr-TR')
        .replace(/\s+/g, ' ')
        .trim();
    if (!normalized) return [];

    const numberedCourtMatch = normalized.match(/(\d{1,2})\.\s*(ceza|hukuk)?\s*dairesi/);
    if (numberedCourtMatch) {
        const number = Number(numberedCourtMatch[1]);
        const family = numberedCourtMatch[2];
        if (family === 'ceza') return [`C${number}`];
        if (family === 'hukuk') return [`H${number}`];
    }

    const numberedDanistayMatch = normalized.match(/(\d{1,2})\.\s*daire\b/);
    if (numberedDanistayMatch) {
        return [`D${Number(numberedDanistayMatch[1])}`];
    }

    if (normalized.includes('ceza genel kurulu')) return ['CGK'];
    if (normalized.includes('hukuk genel kurulu')) return ['HGK'];
    if (
        normalized.includes('vergi dava daireleri kurulu')
        || normalized === 'vddk'
    ) {
        return ['VDDK'];
    }

    return [];
};

const dedupeBirimCodes = (values = [], limit = Infinity) => {
    const unique = [];
    const seen = new Set();

    for (const value of Array.isArray(values) ? values : [values]) {
        const normalized = normalizeBirimCode(value);
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        unique.push(normalized);
        if (unique.length >= limit) break;
    }

    return unique;
};

const expandBirimAdiCode = (value = '') => {
    const normalized = normalizeBirimCode(value);
    if (!normalized || normalized === 'ALL') return '';

    const numberedMatch = normalized.match(/^([HCD])(\d{1,2})$/);
    if (numberedMatch) {
        const no = Number(numberedMatch[2]);
        if (numberedMatch[1] === 'H') return `${no}. Hukuk Dairesi`;
        if (numberedMatch[1] === 'C') return `${no}. Ceza Dairesi`;
        if (numberedMatch[1] === 'D') return `${no}. Daire`;
    }

    if (normalized === 'HGK') return 'Hukuk Genel Kurulu';
    if (normalized === 'CGK') return 'Ceza Genel Kurulu';
    if (normalized === 'VDDK') return 'Vergi Dava Daireleri Kurulu';
    if (normalized === 'IDDK') return 'Idare Dava Daireleri Kurulu';
    if (normalized === 'DBGK') return 'Buyuk Gen.Kur.';
    if (normalized === 'IBK') return 'Ictihatlari Birlestirme Kurulu';
    if (normalized === 'IIK') return 'Idari Isler Kurulu';
    if (normalized === 'DBK') return 'Baskanlar Kurulu';

    return String(value || '').trim();
};

const matchesCourtTypeFamily = (code = '', courtTypes = []) => {
    const normalizedCode = normalizeBirimCode(code);
    if (!normalizedCode) return false;

    const types = Array.isArray(courtTypes) ? courtTypes : [];
    const hasDanistay = types.includes('DANISTAYKARAR');
    const hasYargitay = types.includes('YARGITAYKARARI') || types.includes('ISTINAFHUKUK');

    if (hasDanistay && !hasYargitay) {
        if (SPECIAL_BIRIM_CODES.has(normalizedCode)) {
            return normalizedCode === 'VDDK';
        }
        return DANISTAY_BIRIM_PREFIXES.has(normalizedCode.charAt(0));
    }

    if (hasYargitay && !hasDanistay) {
        if (SPECIAL_BIRIM_CODES.has(normalizedCode)) {
            return normalizedCode === 'HGK' || normalizedCode === 'CGK';
        }
        return YARGITAY_BIRIM_PREFIXES.has(normalizedCode.charAt(0));
    }

    if (hasDanistay && hasYargitay) {
        if (SPECIAL_BIRIM_CODES.has(normalizedCode)) return true;
        return DANISTAY_BIRIM_PREFIXES.has(normalizedCode.charAt(0))
            || YARGITAY_BIRIM_PREFIXES.has(normalizedCode.charAt(0));
    }

    return true;
};

const resolveCourtTypes = ({ source = 'all', filters = {} } = {}) => {
    const normalizedSource = normalizeSource(source);
    const searchArea = normalizeSearchArea(filters?.searchArea || 'auto');

    if (normalizedSource === 'all' && SIMPLE_SEARCH_AREA_COURTS[searchArea]) {
        return {
            supported: true,
            source: normalizedSource,
            courtTypes: [...SIMPLE_SEARCH_AREA_COURTS[searchArea]],
            reason: null,
        };
    }

    if (SIMPLE_SOURCE_COURTS[normalizedSource]) {
        return {
            supported: true,
            source: normalizedSource,
            courtTypes: [...SIMPLE_SOURCE_COURTS[normalizedSource]],
            reason: null,
        };
    }

    if (normalizedSource === 'anayasa') {
        return {
            supported: true,
            source: normalizedSource,
            courtTypes: ['ANAYASA'],
            reason: null,
        };
    }

    if (normalizedSource === 'uyap') {
        return {
            supported: false,
            source: normalizedSource,
            courtTypes: [],
            reason: 'unsupported_source',
        };
    }

    return {
        supported: false,
        source: normalizedSource,
        courtTypes: [],
        reason: 'unsupported_route',
    };
};

const inferPrimaryDomain = ({ effectiveText = '', source = 'all', filters = {} } = {}) => {
    const searchArea = normalizeSearchArea(filters?.searchArea || 'auto');
    if (searchArea === 'ceza') return 'ceza';
    if (searchArea === 'bam' || normalizeSource(source) === 'bam') return 'genel_hukuk';
    const normalized = normalizeText(effectiveText);
    const hasFamilyProtectionSignal = /\b6284\b|zorlama hapsi|uzaklastirma|koruyucu tedbir|onleyici tedbir|tedbir ihlali|ortak konut|musterek konut/.test(normalized);
    if (hasFamilyProtectionSignal) return 'aile';
    const hasPublicProcurementSignal = /\b4734\b|\b4735\b|kamu ihalesi|ihale karari|ihale kararinin iptali|ihale disi birakma|asiri dusuk teklif|yaklasik maliyet|yasaklama karari|ihale komisyonu|ekonomik acidan en avantajli teklif/.test(normalized);
    if (hasPublicProcurementSignal) return 'idare';
    const hasLaborSignal = /(ise iade|gecersiz fesih|performans dusuklugu|performans iyilestirme|performans kriter|objektif kriter|savunma almamis|savunma alinmam|savunmasi alinmam|hakli fesih|kidem tazminati|ihbar tazminati|mobbing|psikolojik taciz|is guvencesi|is sozlesmesi|isveren|isci|calisan|yillik izin|fazla mesai|fazla calisma|is kazasi|meslek hastaligi|hizmet tespiti|sgk)/.test(normalized);
    const hasStrongPublicDisciplineSignal = /(657|disiplin sorusturmasi|memur hakkinda|kamu gorevlisi|gorev mahallini|amirine saygisiz|devlet memuru|idari islem)/.test(normalized);
    if (hasLaborSignal && !hasStrongPublicDisciplineSignal) return 'is_hukuku';
    if (/(657|disiplin sorusturmasi|disiplin cezasi|savunma hakki|idari islem|imar para cezasi|gorev mahallini|amirine saygisiz|memur hakkinda)/.test(normalized)) return 'idare';
    if (/(vergi ziya|vergi ziyai|resen tarh|defter ibraz|zayi belgesi|tarhiyat|vergi inceleme|kdv indirimi|sahte fatura|sahte belge|danistay)/.test(normalized)) return 'vergi';
    const hasMurisMuvazaasi = /(muris muvazaasi|mirastan mal kacirma)/.test(normalized);
    const hasTapuCancellationSignal = /(tapu iptali|tapu iptal|tescil|tapu kaydi|tasinmaz|daire|tarla|arsa)/.test(normalized);
    const hasInheritanceRemedySignal = /(tenkis|sakli pay|vasiyetname|tereke|mirasin reddi|reddi miras|veraset|miras payi|paylasim)/.test(normalized);
    if (hasMurisMuvazaasi && hasTapuCancellationSignal && !hasInheritanceRemedySignal) return 'gayrimenkul';
    if (/(muris muvazaasi|mirastan mal kacirma|mirasci|miras|tenkis|sakli pay|vasiyetname|tereke)/.test(normalized)) return 'miras';
    if (/(tck|cmk|sanik|supheli|mudafi|mudafii|magdur|katilan|ceza|suc|beraat|mahkumiyet|cinsel taciz|uyusturucu madde|delil yetersizligi)/.test(normalized)) return 'ceza';
    if (/(arsa payi karsiligi insaat|kat karsiligi insaat|yuklenici|muteahhit|eksik ifa|eksik imalat|ayipli is|gecikme tazminati|gec teslim)/.test(normalized)) return 'borclar';
    if (/(imar plani|yapi ruhsati|ruhsat iptali|yikim karari|encumen)/.test(normalized)
        || (/\bbelediye\b/.test(normalized) && /\b(imar|ruhsat|yikim)\b/.test(normalized))) return 'idare';
    if (/(anayasa mahkemesi|bireysel basvuru|norm denetimi|kanun iptali|anayasaya aykirilik|makul sure|ifade ozgurlugu)/.test(normalized)
        || /\baym\b/.test(normalized)) return 'anayasa';
    if (/(on odemeli konut|konut gec teslim|teslim tarihi|cezai sart|konut satisi|bedel iadesi)/.test(normalized)) return 'tuketici';
    if (/(ise iade|gecersiz fesih|performans dusuklugu|savunma alinmadan fesih|hakli fesih|kidem tazminati|ihbar tazminati|mobbing|psikolojik taciz|is kazasi|meslek hastaligi|hizmet tespiti|sgk|fazla mesai|fazla calisma|isveren|isci|yillik izin)/.test(normalized)) return 'is_hukuku';
    if (/(itirazin iptali|menfi tespit|icra inkar|kambiyo takibi|imzaya itiraz|ihalenin feshi|kiymet takdiri|iik 67|iik 72)/.test(normalized)) return 'icra';
    if (/(bosanma|velayet|nafaka|6284|uzaklastirma|zorlama hapsi|evlilik birligi)/.test(normalized)) return 'aile';
    if (/(ortakligin giderilmesi|aynen taksim|ecrimisil|elatmanin onlenmesi|tapu iptali)/.test(normalized)) return 'gayrimenkul';
    if (/(tuketici|devre mulk|cayma hakki|on odemeli konut|ayipli mal|ayipli arac|bedel iadesi|garanti|konut satisi|gec teslim|cezai sart)/.test(normalized)) return 'tuketici';
    if (/(sebepsiz zenginlesme|vekalet sozlesmesi|havale|vekil|ucret alacagi|kira sozlesmesi|temerrut nedeniyle tahliye|arsa payi karsiligi insaat|eksik ifa|ayipli is)/.test(normalized)) return 'borclar';
    if (/(marka|haksiz rekabet|iltibas|genel kurul|konkordato)/.test(normalized)) return 'ticaret';
    if (/(imar para cezasi|idari islem|disiplin cezasi)/.test(normalized)) return 'idare';
    const skillGuess = areDomainSkillsDisabled()
        ? DEFAULT_DOMAIN_PROFILE_ID
        : normalizeDomainId(
            buildSkillBackedSearchPackage({
                rawText: effectiveText,
                preferredSource: normalizeSource(source),
            })?.primaryDomain || '',
            DEFAULT_DOMAIN_PROFILE_ID
        );

    if (searchArea === 'danistay') {
        return ['idare', 'vergi'].includes(skillGuess) ? skillGuess : 'idare';
    }

    if (normalizeSource(source) === 'danistay') {
        return ['idare', 'vergi'].includes(skillGuess) ? skillGuess : 'idare';
    }

    if (!skillGuess || skillGuess === DEFAULT_DOMAIN_PROFILE_ID) {
        const domainKeywordFallback = {
            aile: ['bosanma', 'velayet', 'nafaka', '6284', 'uzaklastirma', 'zorlama hapsi', 'evlilik birligi'],
            borclar: ['kira', 'temerrut', 'tahliye', 'tbk', 'kiralanan', 'arsa payi', 'eser sozlesmesi'],
            icra: ['icra', 'haciz', 'itirazin iptali', 'menfi tespit', 'ihalenin feshi', 'meskeniyet', 'iik'],
            gayrimenkul: ['muris muvazaasi', 'tapu iptali', 'tescil', 'ortakligin giderilmesi', 'aynen taksim', 'ecrimisil', 'elatmanin onlenmesi'],
            miras: ['miras', 'tenkis', 'sakli pay', 'vasiyetname', 'tereke', 'muris muvazaasi'],
            ticaret: ['marka', 'haksiz rekabet', 'iltibas', 'genel kurul', 'konkordato', 'ticaret sirketi'],
            idare: ['imar para cezasi', 'yikim karari', 'idari islem', 'disiplin cezasi', 'encumen', 'belediye', 'kamu ihalesi', 'asiri dusuk teklif', 'ihale disi birakma'],
            tuketici: ['ayipli mal', 'cayma hakki', 'tuketici', 'garanti', 'mesafeli satis'],
            ceza: ['tck', 'cmk', 'sanik', 'supheli', 'mudafi', 'magdur', 'cinsel taciz', 'uyusturucu madde', 'beraat'],
        };

        for (const [domain, keywords] of Object.entries(domainKeywordFallback)) {
            if (keywords.some((keyword) => normalized.includes(keyword))) {
                return domain;
            }
        }
    }

    return skillGuess;
};

const resolveRoutedCourtTypes = ({
    baseRouting = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    source = 'all',
    filters = {},
} = {}) => {
    if (!baseRouting?.supported) return baseRouting;

    const normalizedSource = normalizeSource(source);
    const searchArea = normalizeSearchArea(filters?.searchArea || 'auto');

    if (normalizedSource === 'all') {
        if (searchArea === 'bam') {
            return { ...baseRouting, courtTypes: ['ISTINAFHUKUK'] };
        }

        if (primaryDomain === 'vergi' || primaryDomain === 'idare') {
            return { ...baseRouting, courtTypes: ['DANISTAYKARAR'] };
        }

        if (primaryDomain === 'anayasa') {
            return {
                supported: true,
                source: 'anayasa',
                courtTypes: ['ANAYASA'],
                reason: null,
            };
        }

        if (searchArea === 'auto' && primaryDomain === DEFAULT_DOMAIN_PROFILE_ID) {
            return baseRouting;
        }

        return { ...baseRouting, courtTypes: ['YARGITAYKARARI'] };
    }

    return baseRouting;
};

const resolveTargetBirimCodes = ({
    courtTypes = [],
    filters = {},
    effectiveText = '',
    preferredBirimCodes = [],
} = {}) => {
    const explicitCandidates = dedupeBirimCodes([
        ...(Array.isArray(preferredBirimCodes) ? preferredBirimCodes : []),
        ...(Array.isArray(filters?.birimAdiCandidates) ? filters.birimAdiCandidates : []),
        filters?.birimAdi,
    ]);
    const textDerivedSpecialCodes = dedupeBirimCodes(
        extractBirimCodesFromCourtHint(effectiveText).filter((code) => SPECIAL_BIRIM_CODES.has(code)),
        SIMPLE_MAX_TARGET_BIRIM_CODES
    );
    const candidates = dedupeBirimCodes([
        ...explicitCandidates,
        ...textDerivedSpecialCodes,
    ], SIMPLE_MAX_TARGET_BIRIM_CODES);

    return candidates
        .filter((code) => !SPECIAL_BIRIM_CODES.has(code) || explicitCandidates.includes(code) || textDerivedSpecialCodes.includes(code))
        .filter((code) => matchesCourtTypeFamily(code, courtTypes))
        .slice(0, SIMPLE_MAX_TARGET_BIRIM_CODES);
};

const extractAnayasaLinks = (html = '') => {
    const matches = [];
    const regex = /<a[^>]+href="([^"]*kararlarbilgibankasi\.anayasa\.gov\.tr[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = regex.exec(html))) {
        const documentUrl = String(match[1] || '').trim();
        const anchorText = stripHtml(match[2] || '').replace(/\s+/g, ' ').trim();
        const windowStart = Math.max(0, match.index - 320);
        const contextText = stripHtml(String(html).slice(windowStart, match.index + 200))
            .replace(/\s+/g, ' ')
            .trim();
        if (!documentUrl) continue;
        matches.push({
            documentUrl,
            title: anchorText || 'Anayasa Mahkemesi Karari',
            summary: contextText,
        });
    }
    return matches;
};

const ANAYASA_SOURCE_PAGES = {
    anayasa_bireysel_basvuru_makul_sure: [
        'https://www.anayasa.gov.tr/tr/bireysel-basvuru/temel-hak-ve-ozgurluklerin-ihlaline-dair-emsal-kararlar/adil-yargilanma-hakki-medeni-hak-ve-yukumlulukler/kararlar/',
        'https://www.anayasa.gov.tr/tr/bireysel-basvuru/temel-hak-ve-ozgurluklerin-ihlaline-dair-emsal-kararlar/adil-yargilanma-hakki-medeni-hak-ve-yukumlulukler/tum-liste',
    ],
    anayasa_bireysel_basvuru: [
        'https://www.anayasa.gov.tr/tr/bireysel-basvuru/temel-hak-ve-ozgurluklerin-ihlaline-dair-emsal-kararlar/adil-yargilanma-hakki-medeni-hak-ve-yukumlulukler/kararlar/',
        'https://www.anayasa.gov.tr/tr/bireysel-basvuru/temel-hak-ve-ozgurluklerin-ihlaline-dair-emsal-kararlar/adil-yargilanma-hakki-medeni-hak-ve-yukumlulukler/tum-liste',
    ],
    anayasa_norm_denetimi: [
        'https://www.anayasa.gov.tr/tr/kararlar/norm-denetimi-kararlari/',
    ],
};

const resolveAnayasaSourcePages = ({ routingProfile = null } = {}) => {
    const subdomain = String(routingProfile?.subdomain || '').trim();
    return ANAYASA_SOURCE_PAGES[subdomain] || ANAYASA_SOURCE_PAGES.anayasa_bireysel_basvuru;
};

const scoreAnayasaCandidate = ({
    candidate = {},
    mustConcepts = [],
    supportConcepts = [],
    denyConcepts = [],
} = {}) => {
    const haystack = normalizeText([
        candidate?.title,
        candidate?.summary,
        'anayasa mahkemesi bireysel basvuru hak ihlali',
    ].filter(Boolean).join(' '));
    const mustHits = dedupeList((Array.isArray(mustConcepts) ? mustConcepts : []).filter((item) => {
        const token = normalizeText(item);
        return token && haystack.includes(token);
    }));
    const supportHits = dedupeList((Array.isArray(supportConcepts) ? supportConcepts : []).filter((item) => {
        const token = normalizeText(item);
        return token && haystack.includes(token);
    }));
    const denyHits = dedupeList((Array.isArray(denyConcepts) ? denyConcepts : []).filter((item) => {
        const token = normalizeText(item);
        return token && haystack.includes(token);
    }));

    return {
        mustHits,
        supportHits,
        denyHits,
        score: (mustHits.length * 60) + (supportHits.length * 24) - (denyHits.length * 80),
    };
};

const searchAnayasaDecisions = async ({
    routingProfile = null,
    abortSignal = null,
} = {}) => {
    const sourcePages = resolveAnayasaSourcePages({ routingProfile });
    const aggregated = [];
    for (const pageUrl of sourcePages) {
        let html = '';
        try {
            html = await fetchTextWithTimeout(pageUrl, abortSignal);
        } catch {
            html = await fetchTextViaPowerShell(pageUrl, abortSignal);
        }
        aggregated.push(...extractAnayasaLinks(html));
    }

    return aggregated
        .map((candidate, index) => {
            const score = scoreAnayasaCandidate({
                candidate,
                mustConcepts: routingProfile?.mustConcepts || [],
                supportConcepts: routingProfile?.supportConcepts || [],
                denyConcepts: routingProfile?.denyConcepts || [],
            });
            return {
                documentId: '',
                documentUrl: candidate.documentUrl,
                birimAdi: 'Anayasa Mahkemesi',
                itemType: { name: 'ANAYASAKARAR', description: 'Anayasa Mahkemesi Karari' },
                esasNo: '',
                kararNo: '',
                title: candidate.title,
                ozet: candidate.summary,
                snippet: candidate.summary,
                __score: score.score,
                __mustHits: score.mustHits,
                __supportHits: score.supportHits,
                __denyHits: score.denyHits,
                __index: index,
            };
        })
        .filter((item) => item.__denyHits.length === 0)
        .filter((item) => item.__mustHits.length > 0 || item.__supportHits.length > 0)
        .sort((left, right) => {
            if (right.__score !== left.__score) return right.__score - left.__score;
            return left.__index - right.__index;
        })
        .slice(0, 10)
        .map(({ __score, __mustHits, __supportHits, __denyHits, __index, ...item }) => item);
};

const buildCompactCandidateScore = (value, anchorSet) => {
    const normalized = normalizeText(value);
    if (!normalized) return 0;

    const tokens = normalized.split(' ').filter(Boolean);
    let score = anchorSet.has(normalized) ? 100 : 0;
    score += tokens.length * 10;

    for (const token of tokens) {
        if (token.length >= 8) score += 2;
        if (SHORT_LEGAL_TOKENS.has(token)) score += 4;
    }

    return score;
};

const buildCompactPhraseCandidates = (tokens, anchorSet) => {
    const candidates = [];
    const seen = new Set();

    for (const size of [3, 2]) {
        for (let index = 0; index <= tokens.length - size; index += 1) {
            const chunk = tokens.slice(index, index + size);
            const value = chunk.join(' ').trim();
            if (!value) continue;

            const normalized = normalizeText(value);
            if (!normalized || seen.has(normalized)) continue;

            const score = buildCompactCandidateScore(value, anchorSet);
            if (score <= 0) continue;

            seen.add(normalized);
            candidates.push({ value, score });
        }
    }

    return candidates.sort((left, right) => right.score - left.score);
};

const dedupePhraseChunks = (values = [], limit = 3) => {
    const selected = [];
    const seen = new Set();

    for (const value of Array.isArray(values) ? values : [values]) {
        const normalized = normalizeText(value);
        if (!normalized || seen.has(normalized)) continue;

        const overlapsExisting = selected.some((item) =>
            item.includes(normalized) || normalized.includes(item)
        );
        if (overlapsExisting) continue;

        seen.add(normalized);
        selected.push(normalized);
        if (selected.length >= limit) break;
    }

    return selected;
};

const isWeakLongformSignal = (value = '') => {
    const normalized = normalizeText(value);
    if (!normalized) return true;
    if (WEAK_LONGFORM_SIGNAL_TERMS.has(normalized)) return true;
    if (normalized.includes('konuttan uzaklastirilmasini') || normalized.includes('uzaklastirilmasini iletisim')) return true;
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 1 && (QUERY_STOPWORDS.has(normalized) || normalized.length < 4)) return true;
    if (tokens.every((token) => QUERY_STOPWORDS.has(token) || WEAK_LONGFORM_SIGNAL_TERMS.has(token))) return true;
    return false;
};

const filterStrongSignalChunks = (values = []) =>
    dedupePhraseChunks(values, 48).filter((value) => !isWeakLongformSignal(value));

const extractArticlePhraseChunks = (query = '') => {
    const matches = normalizeText(query).match(/\b(?:tck|cmk|tbk|tmk|hmk|iik|ttk|iyuk|vuk)\s+\d{1,3}(?:\/\d+)?\b/g);
    return dedupePhraseChunks(matches || [], 2);
};

const extractOperatorPhraseChunks = (query = '') => {
    const normalized = normalizeText(query);
    if (!normalized) return [];

    const anchorMatches = COMPACT_QUERY_PHRASE_ANCHORS
        .map((phrase) => normalizeText(phrase))
        .filter((phrase) => phrase && normalized.includes(phrase))
        .sort((left, right) => {
            const leftIndex = normalized.indexOf(left);
            const rightIndex = normalized.indexOf(right);
            if (leftIndex !== rightIndex) return leftIndex - rightIndex;
            return right.length - left.length;
        });
    const dedupedAnchors = dedupePhraseChunks(anchorMatches, 3);
    if (dedupedAnchors.length > 0) {
        return dedupePhraseChunks([...dedupedAnchors, ...extractArticlePhraseChunks(normalized)], 3);
    }

    const tokens = normalized
        .split(/\s+/)
        .filter((token) => isQuerySignalToken(token) && !QUERY_STOPWORDS.has(token));
    const anchorSet = new Set(COMPACT_QUERY_PHRASE_ANCHORS.map((value) => normalizeText(value)));
    const candidates = buildCompactPhraseCandidates(tokens, anchorSet)
        .map((item) => item.value)
        .filter((value) => normalizeText(value).split(/\s+/).length >= 2);

    return dedupePhraseChunks([...candidates, ...extractArticlePhraseChunks(normalized)], 3);
};

const hasCezaDrugPossessionDefenseIntent = ({ querySeedText = '', rawText = '' } = {}) => {
    const seedNormalized = normalizeText(querySeedText);
    const rawNormalized = normalizeText(rawText);
    const combined = normalizeText([querySeedText, rawText].filter(Boolean).join(' '));
    const intentText = rawNormalized || seedNormalized;
    const hasDrugContext =
        combined.includes('uyusturucu') ||
        CEZA_DRUG_SUBSTANCE_TOKENS.some((token) => combined.includes(token));
    if (!hasDrugContext) return false;

    const hasPossessionDefense =
        /\b(?:tck\s*191|191|kullanmak icin|kullanma sucu|kullanim sucu|kisisel kullanim|kullanim siniri|bulundurma sucu|bulundurmak sucu|kapsaminda kal|kendi kullanimi|sadece kullanim)\b/.test(intentText);
    return hasPossessionDefense;
};

const buildCezaDefenseOutcomeVariants = ({ querySeedText = '', rawText = '' } = {}) => {
    const combined = normalizeText([querySeedText, rawText].filter(Boolean).join(' '));
    if (!hasCezaDrugPossessionDefenseIntent({ querySeedText, rawText })) return [];

    const variants = [
        'tck 188 kullanmak icin bulundurma kisisel kullanim',
        'tck 188 kullanmak icin bulundurma ticaret kasti',
        'uyusturucu madde ticareti kullanmak icin bulundurma',
        'tck 188 kisisel kullanim ticaret kasti',
        '"ticaret kastinin ispatlanamamasi"+"kullanmak icin bulundurma"',
        '"uyusturucu madde ticareti"+"delil yetersizligi"+"beraat"',
        '"tck 188"+"tck 191"+"kullanmak icin"',
        '"supheden sanik yararlanir"+"uyusturucu madde ticareti"',
        '"kesin ve somut delil bulunmadigi"+"uyusturucu madde ticareti"',
    ];

    if (/(kullanici tanik|tanik beyan)/.test(combined)) {
        variants.push('"kullanici tanik beyani"+"celiski"+"uyusturucu madde ticareti"');
        variants.push('"kullanici tanik beyani"+"delil yetersizligi"+"tck 188"');
    }

    if (/(paketleme|materyal mukayese|folyo|kagit)/.test(combined)) {
        variants.push('"paketleme materyali"+"ticaret kasti"+"delil yetersizligi"');
    }

    if (combined.includes('hassas terazi')) {
        variants.push('"hassas terazi"+"ticaret kasti"+"delil yetersizligi"');
    }

    if (/(kisisel kullanim|kullanim siniri|miktar)/.test(combined)) {
        variants.push('"kisisel kullanim siniri"+"tck 188"+"tck 191"');
    }

    if (/(soyut ihbar|istihbar)/.test(combined)) {
        variants.push('"soyut ihbar"+"uyusturucu madde ticareti"+"delil"');
    }

    return dedupeList(variants.filter(Boolean));
};

const buildCezaFocusedVariants = ({ querySeedText = '', rawText = '' } = {}) => {
    const combined = normalizeText([querySeedText, rawText].filter(Boolean).join(' '));
    const hasDrugContext =
        combined.includes('uyusturucu') ||
        CEZA_DRUG_SUBSTANCE_TOKENS.some((token) => combined.includes(token));
    if (!hasDrugContext) return [];

    const variants = [
        ...buildCezaDefenseOutcomeVariants({ querySeedText, rawText }),
    ];
    const has188 = combined.includes('188');
    const has191 = combined.includes('191');
    const hasPossessionDefense = hasCezaDrugPossessionDefenseIntent({ querySeedText, rawText });
    const hasTradeIntentDispute =
        (combined.includes('ticari') || combined.includes('ticaret') || combined.includes('satis'))
        && (
            combined.includes('ispatlanama')
            || combined.includes('ispatina yeterli olmad')
            || combined.includes('yeterli olmadig')
            || combined.includes('delil yetersiz')
            || combined.includes('kesin ve somut delil bulunmad')
            || combined.includes('suphe')
            || combined.includes('beraat')
        );
    const explicitlyTargets188 = combined.includes('188')
        || combined.includes('ticaret')
        || combined.includes('ticari')
        || combined.includes('satis')
        || combined.includes('saglama');
    const explicitlyTargets191 = hasPossessionDefense;
    const firstSubstance = CEZA_DRUG_SUBSTANCE_TOKENS.find((token) => combined.includes(token));
    const evidenceTokens = CEZA_DRUG_EVIDENCE_TOKENS.filter((token) => combined.includes(token));

    if (explicitlyTargets188 || has188 || combined.includes('ticaret')) {
        variants.push(dedupeList([
            firstSubstance || 'uyusturucu',
            'ticaret',
            has188 ? '188' : '',
        ]).map((token) => `+${token}`).join(' '));
    }

    if (
        explicitlyTargets191
        || (
            !explicitlyTargets188
            && (has191 || combined.includes('kullanmak') || combined.includes('kullanma') || combined.includes('bulundurma'))
        )
    ) {
        variants.push(dedupeList([
            'kullanmak',
            'bulundurma',
            has191 ? '191' : '',
        ]).map((token) => `+${token}`).join(' '));
        variants.push(dedupeList([
            'kisisel',
            'kullanim',
            'ticaret',
            'kasti',
        ]).map((token) => `+${token}`).join(' '));
    }

    if (firstSubstance && evidenceTokens.length > 0) {
        variants.push(dedupeList([
            evidenceTokens[0],
            firstSubstance,
            has188 || combined.includes('ticaret') ? 'ticaret' : '',
        ]).map((token) => `+${token}`).join(' '));
    }

    return dedupeList(variants.filter(Boolean));
};

const filterConflictingCezaVariants = ({
    variants = [],
    querySeedText = '',
    rawText = '',
} = {}) => {
    const normalizedContext = normalizeText(rawText || querySeedText);
    if (hasCezaDrugPossessionDefenseIntent({ querySeedText, rawText })) {
        return dedupeList(variants.filter(Boolean));
    }

    const explicitlyTargets188 = normalizedContext.includes('188')
        || normalizedContext.includes('ticaret')
        || normalizedContext.includes('ticari')
        || normalizedContext.includes('satis')
        || normalizedContext.includes('saglama');
    const explicitlyTargets191 = normalizedContext.includes('191')
        || normalizedContext.includes('kullanmak')
        || normalizedContext.includes('kullanma')
        || normalizedContext.includes('kullanim')
        || normalizedContext.includes('bulundurma')
        || normalizedContext.includes('bulundurmak')
        || normalizedContext.includes('kapsaminda kal')
        || normalizedContext.includes('kisisel kullanim');

    if (
        (!explicitlyTargets188 && !explicitlyTargets191)
        || (explicitlyTargets188 && explicitlyTargets191)
    ) {
        return dedupeList(variants.filter(Boolean));
    }

    const blockedTerms = explicitlyTargets188
        ? ['191', 'kullanmak icin bulundurma', 'kisisel kullanim']
        : ['188', 'uyusturucu madde ticareti', 'ticaret kasti', 'saglama'];

    return dedupeList(
        variants.filter((variant) => {
            const normalizedVariant = normalizeText(variant);
            if (!normalizedVariant) return false;
            return !blockedTerms.some((term) => normalizedVariant.includes(normalizeText(term)));
        })
    );
};

const getResultScoringText = (result = {}) => normalizeText([
    result?.title,
    result?.daire,
    result?.mahkeme,
    result?.courtType,
    result?.documentText,
    result?.fullText,
    result?.ozet,
    result?.snippet,
    result?.summaryText,
    result?.selectionReason,
    result?.matchReason,
    ...(Array.isArray(result?.contentMatchedFactPattern) ? result.contentMatchedFactPattern : []),
].filter(Boolean).join(' '));

const isCezaDrugDefenseSearchContext = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    legalSearchPacket = null,
    userRole = '',
} = {}) => {
    if (normalizeDomainId(primaryDomain || legalSearchPacket?.primaryDomain, '') !== 'ceza') return false;
    const haystack = normalizeText([
        rawText,
        querySeedText,
        userRole,
        legalSearchPacket?.caseType,
        legalSearchPacket?.coreIssue,
        legalSearchPacket?.searchSeedText,
        ...(Array.isArray(legalSearchPacket?.requiredConcepts) ? legalSearchPacket.requiredConcepts : []),
        ...(Array.isArray(legalSearchPacket?.supportConcepts) ? legalSearchPacket.supportConcepts : []),
        ...(Array.isArray(legalSearchPacket?.evidenceConcepts) ? legalSearchPacket.evidenceConcepts : []),
    ].filter(Boolean).join(' '));

    const hasDrug = haystack.includes('uyusturucu')
        || CEZA_DRUG_SUBSTANCE_TOKENS.some((token) => haystack.includes(token));
    if (!hasDrug) return false;

    const normalizedRole = normalizeText(userRole);
    const explicitDefenseRole = /sanik|supheli|mudafii|mudafi|savunma/.test(normalizedRole);
    const defenseCounselIntent = /mudafii|mudafi|savunma|lehe/.test(haystack);
    const defenseOutcomeIntent = /beraat|delil yetersiz|supheden sanik|ispatlanama|ispatina yeterli olmad|kesin ve somut delil bulunmad|vasif degisikligi/.test(haystack);
    const possessionBridge = /(tck 191|kullanmak icin|kisisel kullanim|kullanim siniri|bulundurma)/.test(haystack);
    const tradeBridge = /(tck 188|uyusturucu madde ticareti|ticaret kasti|ticari kast|satis amac|saglama)/.test(haystack);
    const possessionDefenseIntent = hasCezaDrugPossessionDefenseIntent({ querySeedText, rawText })
        && possessionBridge
        && (explicitDefenseRole || defenseCounselIntent || defenseOutcomeIntent);

    if (explicitDefenseRole && (possessionBridge || tradeBridge || defenseOutcomeIntent)) return true;
    return (defenseCounselIntent || defenseOutcomeIntent) && (possessionDefenseIntent || tradeBridge);
};

const assessCezaDrugDefenseResultGate = (result = {}) => {
    const text = getResultScoringText(result);
    const contentFit = Number(result?.contentFitScore ?? result?.candidateScore ?? result?.relevanceScore ?? 0) || 0;
    const favorable = Number(result?.favorableApplicabilityScore || 0) || 0;
    const proceduralHits = Array.isArray(result?.contentProceduralHits) ? result.contentProceduralHits.length : 0;
    const evidenceHits = Array.isArray(result?.matchedEvidenceConcepts) ? result.matchedEvidenceConcepts.length : 0;
    const factHits = Array.isArray(result?.contentMatchedFactPattern) ? result.contentMatchedFactPattern.length : 0;
    const substantiveHits = Array.isArray(result?.contentMatchedSubstantive) ? result.contentMatchedSubstantive.length : 0;

    const hasDrug = /uyusturucu|metamfetamin|kokain|eroin|pregabalin|kannabinoid|sentetik/.test(text);
    const hasTradeCore = /tck 188|uyusturucu madde ticareti|ticaret kasti|ticari kast|ticari amac|satis amac|satmak amac|saglama/.test(text);
    const hasDefenseBridge = /(delil yetersiz|kesin ve somut delil bulunmad|supheden sanik yararlan|ispatlanama|beraat|vasif degisikligi)/.test(text);
    const hasPossessionBridge = /(tck 191|kullanmak icin|kisisel kullanim|kullanim siniri)/.test(text)
        && (hasTradeCore || hasDefenseBridge);
    const hasEvidenceBridge = /(hassas terazi|paketleme|kullanici tanik|tanik beyan|materyal mukayese|fiziki takip|kriminal rapor)/.test(text)
        && (hasTradeCore || hasDefenseBridge);
    const hasOnlyTck191Procedure = /(tck 191|kullanmak icin uyusturucu madde bulundurma)/.test(text)
        && !hasTradeCore
        && !hasDefenseBridge
        && !hasEvidenceBridge;
    const proceduralDominant = proceduralHits >= 2
        && proceduralHits > (evidenceHits + factHits + substantiveHits + 1);

    if (!hasDrug) {
        return { accepted: false, reason: 'drug_core_missing' };
    }

    if (hasOnlyTck191Procedure || (proceduralDominant && favorable < 60 && contentFit < 80)) {
        return { accepted: false, reason: 'tck191_procedural_only' };
    }

    if (favorable >= 60 && contentFit >= 50 && (hasTradeCore || hasPossessionBridge || hasEvidenceBridge)) {
        return { accepted: true, reason: 'supporting_defense_core' };
    }

    if (contentFit >= 80 && (hasTradeCore || hasEvidenceBridge)) {
        return { accepted: true, reason: 'high_fit_trade_core' };
    }

    if (contentFit >= 70 && hasPossessionBridge) {
        return { accepted: true, reason: 'possession_trade_bridge' };
    }

    return { accepted: false, reason: 'defense_core_too_weak' };
};

const hasCezaDrugDefenseGateContent = (result = {}) => {
    const text = normalizeText([
        result?.summaryText,
        result?.ozet,
        result?.snippet,
        result?.decisionText,
        result?.content,
    ].filter(Boolean).join(' '));
    if (text.length >= 80) return true;
    return [
        result?.contentMatchedFactPattern,
        result?.contentMatchedSubstantive,
        result?.matchedEvidenceConcepts,
        result?.matchedRequiredConcepts,
    ].some((items) => Array.isArray(items) && items.length > 0);
};

const applyCezaDrugDefenseResultGate = ({
    results = [],
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    legalSearchPacket = null,
    userRole = '',
} = {}) => {
    if (!isCezaDrugDefenseSearchContext({
        primaryDomain,
        rawText,
        querySeedText,
        legalSearchPacket,
        userRole,
    })) {
        return {
            results,
            rejected: [],
            applied: false,
        };
    }

    const accepted = [];
    const rejected = [];
    for (const result of Array.isArray(results) ? results : []) {
        const assessment = assessCezaDrugDefenseResultGate(result);
        if (assessment.accepted) {
            accepted.push({
                ...result,
                defenseResultGateReason: assessment.reason,
            });
        } else if (!hasCezaDrugDefenseGateContent(result)) {
            accepted.push({
                ...result,
                defenseResultGateReason: 'metadata_insufficient_soft_gate',
            });
        } else {
            rejected.push({
                documentId: result?.documentId || null,
                title: result?.title || null,
                reason: assessment.reason,
                contentFitScore: result?.contentFitScore ?? result?.candidateScore ?? null,
                favorableApplicabilityScore: result?.favorableApplicabilityScore ?? null,
            });
        }
    }

    return {
        results: accepted,
        rejected,
        applied: true,
    };
};

const buildDocumentRerankSignals = async ({
    querySeedText = '',
    rawText = '',
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    packet = null,
    skillPlan = null,
    agentBundle: injectedAgentBundle = null,
    userRole = '',
} = {}) => {
    let agentBundle = injectedAgentBundle;
    let agentAnalysis = injectedAgentBundle?.analysis || null;
    let agentQueryPlan = injectedAgentBundle?.queryPlan || null;
    const useAgentPipeline = String(process.env.LEGAL_AGENT_PIPELINE || '1').trim() !== '0';
    if (!agentBundle && useAgentPipeline && (querySeedText || rawText)) {
        try {
            agentBundle = await buildAgentSignalBundle({
                rawText: [querySeedText, rawText].filter(Boolean).join(' ').trim(),
            });
            agentAnalysis = agentBundle?.analysis || null;
            agentQueryPlan = agentBundle?.queryPlan || null;
        } catch {
            agentBundle = null;
            agentAnalysis = null;
            agentQueryPlan = null;
        }
    }
    const fallbackSkillPackage = (skillPlan || areDomainSkillsDisabled())
        ? null
        : buildSkillBackedSearchPackage({
            rawText: [querySeedText, rawText].filter(Boolean).join(' ').trim(),
            preferredSource: 'all',
        });
    const resolvedSkillPlan = skillPlan || (
        fallbackSkillPackage?.primaryDomain === primaryDomain
            ? fallbackSkillPackage?.strategies?.[0]?.plan || null
            : null
    );
    const skillRetrieval = dedupePhraseChunks(resolvedSkillPlan?.retrievalConcepts || [], 6);
    const skillSupport = dedupePhraseChunks(resolvedSkillPlan?.supportConcepts || [], 4);
    const skillEvidence = dedupePhraseChunks(resolvedSkillPlan?.evidenceConcepts || [], 4);
    const deterministicLongformTerms = extractSimpleLongformTerms({
        primaryDomain,
        rawText,
        querySeedText,
        packet,
    }).slice(0, 8);
    const queryProfile = buildLegalQueryProfile({
        primaryDomain,
        rawText,
        querySeedText,
        caseType: packet?.caseType || '',
        packet,
        userRole,
    });
    const profileMustConcepts = filterStrongSignalChunks(queryProfile?.mustConcepts || []).slice(0, 8);
    const deterministicMustConcepts = filterStrongSignalChunks(deterministicLongformTerms).slice(0, 8);
    const agenticMustConcepts = dedupePhraseChunks(
        [
            ...deterministicMustConcepts,
            ...(
                Array.isArray(agentAnalysis?.requiredConcepts) && agentAnalysis.requiredConcepts.length > 0
                    ? filterStrongSignalChunks(agentAnalysis.requiredConcepts)
                    : (resolvedSkillPlan?.requiredConcepts || resolvedSkillPlan?.mustConcepts || [])
            ),
            ...profileMustConcepts,
        ],
        6
    );
    const agenticContrastConcepts = dedupePhraseChunks(resolvedSkillPlan?.contrastConcepts || [], 6);
    const agenticNegativeConcepts = dedupePhraseChunks(
        Array.isArray(agentAnalysis?.negativeConcepts) && agentAnalysis.negativeConcepts.length > 0
            ? agentAnalysis.negativeConcepts
            : [],
        10
    );
    const hasAgenticSignalAuthority =
        agenticMustConcepts.length > 0
        || agenticContrastConcepts.length > 0;
    const phraseSignals = filterStrongSignalChunks([
        ...extractOperatorPhraseChunks(querySeedText),
        ...extractOperatorPhraseChunks(rawText),
        ...skillRetrieval,
        ...skillSupport,
    ]).slice(0, 16);
    const queryCorePhraseSignals = filterStrongSignalChunks([
        ...deterministicMustConcepts,
        ...profileMustConcepts,
        ...extractOperatorPhraseChunks(querySeedText),
        ...extractOperatorPhraseChunks(rawText),
        ...extractArticlePhraseChunks(querySeedText),
        ...extractArticlePhraseChunks(rawText),
        ...skillRetrieval,
    ]).slice(0, 8);
    // Cross-domain safety net: scan ALL domain keyword lists and add any keyword
    // whose normalized form appears in the query text, regardless of detected domain.
    // This ensures substantive/factPattern signals work even when domain detection fails
    // (e.g. borclar queries detected as null).
    const queryTextNormalized = normalizeText([querySeedText, rawText].filter(Boolean).join(' '));
    const crossDomainSubstantive = [];
    if (queryTextNormalized && !hasAgenticSignalAuthority) {
        Object.entries(DOMAIN_SUBSTANTIVE_SIGNAL_MAP).forEach(([, keywords]) => {
            (keywords || []).forEach((kw) => {
                const nkw = normalizeText(kw);
                if (nkw && nkw.length > 2 && queryTextNormalized.includes(nkw)) {
                    crossDomainSubstantive.push(kw);
                }
            });
        });
    }

    const substantiveSignals = filterStrongSignalChunks([
        ...deterministicMustConcepts,
        ...extractArticlePhraseChunks(querySeedText),
        ...extractArticlePhraseChunks(rawText),
        ...skillRetrieval,
        ...skillSupport,
        ...(hasAgenticSignalAuthority ? [] : (DOMAIN_SUBSTANTIVE_SIGNAL_MAP[primaryDomain] || [])),
        ...crossDomainSubstantive,
    ]).slice(0, 28);
    const evidenceSignals = dedupePhraseChunks(skillEvidence, 10);
    const agentQuerySignals = dedupePhraseChunks(
        Array.isArray(agentQueryPlan?.queries) ? agentQueryPlan.queries : [],
        6
    );
    const factPatternSignals = filterStrongSignalChunks([
        ...deterministicMustConcepts,
        ...agenticMustConcepts,
        ...agentQuerySignals,
        ...skillSupport,
        ...skillEvidence,
    ]).slice(0, 20);
    const tokenSignals = dedupeList([
        ...phraseSignals.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
        ...normalizeText(querySeedText).split(/\s+/),
        ...deterministicMustConcepts.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
        ...skillRetrieval.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
        ...skillSupport.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
        ...skillEvidence.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
    ])
        .map((token) => normalizeText(token))
        .filter((token) => token && !QUERY_STOPWORDS.has(token) && !WEAK_LONGFORM_SIGNAL_TERMS.has(token) && isQuerySignalToken(token))
        .slice(0, 24);
    const queryCoreTokenSignals = dedupeList([
        ...queryCorePhraseSignals.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
        ...normalizeText(querySeedText).split(/\s+/),
        ...deterministicMustConcepts.flatMap((phrase) => normalizeText(phrase).split(/\s+/)),
    ])
        .map((token) => normalizeText(token))
        .filter((token) => token && !QUERY_STOPWORDS.has(token) && !WEAK_LONGFORM_SIGNAL_TERMS.has(token) && isQuerySignalToken(token))
        .slice(0, 18);
    const mustSignals = dedupePhraseChunks([
        ...deterministicMustConcepts,
        ...agenticMustConcepts,
        ...queryCorePhraseSignals.slice(0, 2),
    ], 8);
    const contrastSignals = dedupePhraseChunks(agenticContrastConcepts, 8);
    const negativeSignals = dedupePhraseChunks(
        [
            ...(Array.isArray(resolvedSkillPlan?.negativeConcepts) ? resolvedSkillPlan.negativeConcepts : []),
            ...agenticNegativeConcepts,
        ],
        14
    )
        .map((value) => normalizeText(value))
        .filter(Boolean);

    return {
        phraseSignals,
        queryCorePhraseSignals,
        substantiveSignals,
        evidenceSignals,
        factPatternSignals,
        tokenSignals,
        queryCoreTokenSignals,
        mustSignals,
        contrastSignals,
        negativeSignals,
        agentDiagnostics: agentAnalysis
            ? {
                domain: agentAnalysis?.domain || null,
                birim: agentAnalysis?.birim || null,
                requiredConcepts: agentAnalysis?.requiredConcepts || [],
                negativeConcepts: agentAnalysis?.negativeConcepts || [],
                queryMode: agentQueryPlan?.queryMode || null,
                queryCount: Array.isArray(agentQueryPlan?.queries) ? agentQueryPlan.queries.length : 0,
            }
            : null,
    };
};

const scoreDocumentAgainstSignals = ({
    documentText = '',
    signals = {},
} = {}) => {
    const normalizedDocument = normalizeText(documentText);
    if (!normalizedDocument) {
        return {
            score: 0,
            phraseHits: [],
            queryCorePhraseHits: [],
            substantiveHits: [],
            evidenceHits: [],
            factPatternHits: [],
            tokenHits: [],
            queryCoreTokenHits: [],
            mustHits: [],
            contrastHits: [],
            negativeHits: [],
            proceduralHits: [],
        };
    }

    const phraseHits = (signals?.phraseSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const queryCorePhraseHits = (signals?.queryCorePhraseSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const substantiveHits = (signals?.substantiveSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const evidenceHits = (signals?.evidenceSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const factPatternHits = (signals?.factPatternSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const tokenHits = (signals?.tokenSignals || []).filter((token) => token && normalizedDocument.includes(token));
    const queryCoreTokenHits = (signals?.queryCoreTokenSignals || []).filter((token) => token && normalizedDocument.includes(token));
    const mustHits = (signals?.mustSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const contrastHits = (signals?.contrastSignals || []).filter((phrase) => phrase && conceptMatchesText(normalizedDocument, phrase));
    const negativeHits = (signals?.negativeSignals || []).filter((token) => token && conceptMatchesText(normalizedDocument, token));
    const domainProceduralMarkers = PROCEDURAL_DECISION_MARKERS;
    const proceduralHits = domainProceduralMarkers.filter((marker) => normalizedDocument.includes(marker));

    let score = (phraseHits.length * 165)
        + (queryCorePhraseHits.length * 220)
        + (substantiveHits.length * 126)
        + (evidenceHits.length * 48)
        + (factPatternHits.length * 72)
        + (tokenHits.length * 12)
        + (queryCoreTokenHits.length * 18)
        + (mustHits.length * 210)
        - (contrastHits.length * 32)
        - (negativeHits.length * 54)
        - (proceduralHits.length * 30);

    if (queryCorePhraseHits.length >= 1) score += 120;
    if (queryCorePhraseHits.length >= 2) score += 160;
    if (mustHits.length >= 1) score += 140;
    if (mustHits.length >= 2) score += 180;
    if (substantiveHits.length >= 2) score += 105;
    if (substantiveHits.length >= 4) score += 135;
    if (evidenceHits.length >= 2) score += 60;
    if (factPatternHits.length >= 2) score += 90;
    if (factPatternHits.length >= 4) score += 120;

    if ((signals?.queryCorePhraseSignals || []).length >= 2 && queryCorePhraseHits.length === 0) {
        score -= queryCoreTokenHits.length === 0 ? 420 : 260;
    } else if ((signals?.queryCorePhraseSignals || []).length === 1 && queryCorePhraseHits.length === 0 && queryCoreTokenHits.length < 3) {
        score -= 180;
    } else if ((signals?.queryCoreTokenSignals || []).length >= 5 && queryCoreTokenHits.length < 2) {
        score -= 150;
    }

    if ((signals?.mustSignals || []).length >= 2 && mustHits.length === 0) {
        score -= (contrastHits.length > 0) ? 420 : 300;
    } else if ((signals?.mustSignals || []).length >= 1 && mustHits.length === 0) {
        score -= contrastHits.length > 0 ? 260 : 180;
    }

    if (contrastHits.length > 0 && mustHits.length === 0) {
        score -= 180 + (contrastHits.length * 32);
    }

    if (proceduralHits.length >= 2 && factPatternHits.length === 0 && substantiveHits.length === 0 && phraseHits.length <= 1 && tokenHits.length <= 4) {
        score -= 360;
    } else if (proceduralHits.length >= substantiveHits.length + 2) {
        score -= 180;
    }

    if (proceduralHits.length > 0 && factPatternHits.length === 0 && evidenceHits.length === 0) {
        score -= 120;
    }

    return {
        score,
        phraseHits,
        queryCorePhraseHits,
        substantiveHits,
        evidenceHits,
        factPatternHits,
        tokenHits,
        queryCoreTokenHits,
        mustHits,
        contrastHits,
        negativeHits,
        proceduralHits,
    };
};

const scoreMetadataCandidate = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    signals = {},
} = {}) => {
    const metadataText = [
        String(result?.title || '').trim(),
        String(result?.summaryText || result?.ozet || result?.snippet || '').trim(),
        String(result?.daire || '').trim(),
        String(result?.source || '').trim(),
        String(result?.esasNo || '').trim(),
        String(result?.kararNo || '').trim(),
    ].filter(Boolean).join('\n');

    const baseScore = scoreDocumentAgainstSignals({
        documentText: metadataText,
        primaryDomain,
        signals,
    });

    let score = Number(baseScore.score || 0);
    if (baseScore.queryCorePhraseHits.length > 0) score += 140;
    if (baseScore.substantiveHits.length > 0) score += 70;
    if (baseScore.factPatternHits.length > 1) score += 30;
    if (baseScore.proceduralHits.length > 0 && baseScore.substantiveHits.length === 0) score -= 40;

    return {
        ...baseScore,
        score,
    };
};

export const compactSimpleLegalQuery = (rawText = '') => {
    const { text } = sanitizeLegalInput(rawText);
    const trimmed = String(text || '').trim();
    const wordCount = trimmed.split(/\s+/).filter(Boolean).length;

    if (!trimmed) return '';
    if (trimmed.length <= 220 && wordCount <= 30) return trimmed;

    const normalized = normalizeForCompactQuery(trimmed) || normalizeText(trimmed);
    const anchorSet = new Set(COMPACT_QUERY_PHRASE_ANCHORS.map((value) => normalizeText(value)));
    const selected = [];
    const seen = new Set();

    for (const phrase of COMPACT_QUERY_PHRASE_ANCHORS) {
        const normalizedPhrase = normalizeText(phrase);
        if (normalized.includes(normalizedPhrase) && !seen.has(normalizedPhrase)) {
            seen.add(normalizedPhrase);
            selected.push(phrase);
            if (selected.length >= 3) break;
        }
    }

    const tokens = normalized
        .split(/\s+/)
        .filter((token) => isQuerySignalToken(token) && !QUERY_STOPWORDS.has(token));

    const candidates = buildCompactPhraseCandidates(tokens, anchorSet);
    for (const candidate of candidates) {
        const normalizedCandidate = normalizeText(candidate.value);
        if (seen.has(normalizedCandidate)) continue;
        seen.add(normalizedCandidate);
        selected.push(candidate.value);
        if (selected.length >= 6) break;
    }

    if (selected.length === 0) {
        for (const token of tokens.slice(0, 6)) {
            if (seen.has(token)) continue;
            seen.add(token);
            selected.push(token);
        }
    }

    const compact = selected.join(' ').replace(/\s+/g, ' ').trim();
    if (compact) return compact.slice(0, 120).trim();

    return trimmed.slice(0, 120).trim();
};

export const buildQuotedRequiredPhraseVariant = (query = '') => {
    const sanitized = String(query || '').replace(/\s+/g, ' ').trim();
    if (!sanitized) return '';
    if (/[+\-"]|\b(?:AND|OR|NOT)\b/i.test(sanitized)) return '';

    const phraseChunks = extractOperatorPhraseChunks(sanitized);
    if (phraseChunks.length === 0) return '';

    // Bedesten strict timeouts spike when every chunk is mandatory; keep one hard anchor.
    return phraseChunks.map((phrase, index) => (
        index === 0 ? `+"${phrase}"` : `"${phrase}"`
    )).join(' ');
};

export const buildRequiredTermVariant = (query = '') => {
    const sanitized = String(query || '').replace(/\s+/g, ' ').trim();
    if (!sanitized) return '';
    if (/[+\-"]|\b(?:AND|OR|NOT)\b/i.test(sanitized)) return '';

    const tokens = normalizeText(sanitized)
        .split(/\s+/)
        .filter((token) =>
            token && !QUERY_STOPWORDS.has(token) && (token.length >= 4 || SHORT_LEGAL_TOKENS.has(token))
        )
        .slice(0, 4);

    if (tokens.length < 2) return '';

    const dedupedTokens = dedupeList(tokens);
    const structuredTerms = [
        dedupedTokens.slice(0, 2).join(' '),
        ...dedupedTokens.slice(2),
    ].filter(Boolean);

    return structuredTerms.map((term, index) => (
        index === 0
            ? `+"${term}"`
            : term
    )).join(' ');
};

const SIMPLE_LONGFORM_QUERY_STOPWORDS = new Set([
    'karar',
    'mahkeme',
    'dava',
    'davasi',
    'dosya',
    'delil',
    'rapor',
    'tutanak',
    'beyan',
    'beyani',
    'olay',
    'uyusmazlik',
    'uyusmazligi',
    'talep',
    'istem',
    'sonuc',
    'gerekce',
    'hukuk',
    'hukuku',
    'ceza',
]);

const DOMAIN_LOCKED_OVERRIDES = new Set();

const DOMAIN_SAFE_VARIANT_LEXICON = {
    aile: [
        'bosanma',
        'velayet',
        'nafaka',
        'kusur durumu',
        'kisisel iliski',
        'mal rejimi',
        '6284',
        'uzaklastirma',
        'evlilik birligi',
    ],
    gayrimenkul: [
        'tapu',
        'tescil',
        'ortakligin giderilmesi',
        'aynen taksim',
        'ecrimisil',
        'elatmanin onlenmesi',
        'tapu iptali tescil',
        'muris muvazaasi',
        'kat mulkiyeti',
    ],
    miras: [
        'miras',
        'tenkis',
        'sakli pay',
        'vasiyetname',
        'tereke',
        'mirasin reddi',
        'reddi miras',
        'muris muvazaasi',
        'veraset',
    ],
    ticaret: [
        'ttk',
        'anonim sirket',
        'genel kurul',
        'genel kurul karari',
        'genel kurul karari iptali',
        'pay sahipligi',
        'pay sahibi',
        'cagri usulsuzlugu',
        'usulsuz cagri',
        'muhalefet serhi',
        'marka',
        'marka hakki',
        'iltibas',
        'haksiz rekabet',
        'konkordato',
        'ticaret mahkemesi',
    ],
};

const DOMAIN_BLOCKED_VARIANT_TOKENS = {
    aile: ['uyusturucu', 'ceza', 'gocmen kacakciligi', 'cumhurbaskanina hakaret', 'marka', 'konkordato'],
    gayrimenkul: ['uyusturucu', 'nafaka', 'velayet', '6284', 'ceza', 'disiplin cezasi'],
    miras: ['uyusturucu', 'nafaka', 'velayet', '6284', 'ceza', 'disiplin cezasi'],
    ticaret: ['uyusturucu', 'bosanma', 'velayet', 'nafaka', 'ceza dairesi', 'danistay'],
};

const DOMAIN_QUERY_FORBIDDEN_PATTERNS = {
    ceza: [
        /\bise iade\b/,
        /\bgecersiz fesih\b/,
        /\bfazla mesai\b/,
        /\bfazla calisma\b/,
        /\bis hukuku\b/,
    ],
    aile: [
        /\bceza dairesi\b/,
        /\bhukuk dairesi\b/,
        /\bceza genel kurulu\b/,
        /\bdanistay\b/,
        /\buyusturucu\b/,
    ],
    borclar: [
        /\bceza dairesi\b/,
        /\bdanistay\b/,
    ],
    is_hukuku: [
        /\bceza dairesi\b/,
        /\bdanistay\b/,
        /\buyusturucu\b/,
    ],
};

const filterQueriesForPrimaryDomain = (queries = [], primaryDomain = DEFAULT_DOMAIN_PROFILE_ID) => {
    const patterns = DOMAIN_QUERY_FORBIDDEN_PATTERNS[normalizeDomainId(primaryDomain, DEFAULT_DOMAIN_PROFILE_ID)] || [
        /\bceza dairesi\b/,
        /\bhukuk dairesi\b/,
    ];
    const filtered = [];
    const seen = new Set();
    for (const query of Array.isArray(queries) ? queries : []) {
        const compact = String(query || '').replace(/\s+/g, ' ').trim();
        const normalized = normalizeText(compact);
        if (!compact || !normalized || patterns.some((pattern) => pattern.test(normalized)) || seen.has(compact)) {
            continue;
        }
        seen.add(compact);
        filtered.push(compact);
    }
    return filtered;
};

const SPECIAL_RECALL_PACKETS = {
    ceza: [
        {
            test: /(uyusturucu|tck 188|tck 191|metamfetamin|kokain|pregabalin|sentetik kannabinoid)/,
            queries: [
                '"uyusturucu madde ticareti"+"tck 188"+"ticaret kasti"',
                '"uyusturucu madde ticareti"+"kullanici tanik beyani"+"ticaret kasti"',
                '"materyal mukayese tutanagi"+"kriminal rapor"+"uyusturucu madde ticareti"',
            ],
        },
        {
            test: /(silahla ates|meskun mahal|6136|genel guvenligin tehlikeye sokulmasi)/,
            queries: [
                '"meskun mahalde silahla ates etme"+"6136"',
                '"genel guvenligin kasten tehlikeye sokulmasi"+"silahla ates"',
            ],
        },
        {
            test: /(hakaret|sosyal medya|iletisim yoluyla)/,
            queries: [
                '"hakaret sucu"+"sosyal medya"',
                '"iletisim yoluyla hakaret"+"alenen hakaret"',
            ],
        },
    ],
    aile: [
        {
            test: /(bosanma|velayet|nafaka|kusur|kisisel iliski|cocugun ustun yarari)/,
            queries: [
                '"bosanma"+"velayet"+"nafaka"+"kusur durumu"',
                '"cocugun ustun yarari"+"kisisel iliski"+"velayet"',
                '"yoksulluk nafakasi"+"istirak nafakasi"+"bosanma"',
                '"aile mahkemesi"+"bosanma"+"velayet"',
                '"evlilik birliginin sarsilmasi"+"bosanma"+"kusur"',
                '"siddetli gecimsizlik"+"bosanma"+"velayet"',
                '"tmk 166"+"evlilik birliginin sarsilmasi"+"bosanma"',
                '"tmk 166"+"velayet"+"nafaka"',
            ],
        },
        {
            test: /(6284|uzaklastirma|zorlama hapsi|koruyucu tedbir|onleyici tedbir)/,
            queries: [
                '"6284"+"uzaklastirma tedbiri"+"zorlama hapsi"',
                '"koruyucu tedbir"+"6284"+"tedbir ihlali"',
                '"aile mahkemesi"+"uzaklastirma"+"6284"',
            ],
        },
    ],
    icra: [
        {
            test: /(itirazin iptali|cari hesap|iik 67|icra inkar)/,
            queries: [
                '"itirazin iptali"+"cari hesap"+"iik 67"',
                '"icra inkar tazminati"+"itirazin iptali"',
            ],
        },
        {
            test: /(menfi tespit|iik 72|teminat)/,
            queries: [
                '"menfi tespit"+"iik 72"+"teminat"',
                '"menfi tespit davasi"+"icra takibi"',
            ],
        },
    ],
    is_hukuku: [
        {
            test: /(ise iade|gecersiz fesih|savunma alinmadan|son care|performans dusuklugu)/,
            queries: [
                '"ise iade"+"gecersiz fesih"',
                '"savunma alinmadan fesih"+"son care ilkesi"',
                '"performans dusuklugu"+"ise iade"',
            ],
        },
        {
            test: /(hakli fesih|istifa|kidem tazminati|ihbar tazminati)/,
            queries: [
                '"hakli fesih"+"kidem tazminati"+"istifa"',
                '"isci feshi"+"hakli neden"+"kidem tazminati"',
                '"ucretin odenmemesi"+"hakli fesih"+"kidem tazminati"',
            ],
        },
        {
            test: /(mobbing|psikolojik taciz)/,
            queries: [
                '"mobbing"+"manevi tazminat"+"is yeri"',
                '"psikolojik taciz"+"manevi tazminat"+"is hukuku"',
                '"mobbing"+"isveren"+"manevi zarar"',
            ],
        },
        {
            test: /(is kazasi|meslek hastaligi|surekli is goremezlik|destekten yoksun)/,
            queries: [
                '"is kazasi"+"maddi manevi tazminat"',
                '"is kazasi"+"kusur raporu"+"maluliyet"',
                '"meslek hastaligi"+"is kazasi"+"tazminat"',
            ],
        },
        {
            test: /(fazla mesai|fazla calisma|bordro|ihtirazi kayit)/,
            queries: [
                '"fazla calisma"+"bordro"+"ihtirazi kayit"',
                '"fazla mesai"+"puantaj"+"tanik beyanlari"',
            ],
        },
        {
            test: /(hizmet tespiti|sgk)/,
            queries: [
                '"hizmet tespiti"+"sgk"',
                '"sigortasiz calisma"+"hizmet tespiti"',
            ],
        },
    ],
    borclar: [
        {
            test: /(kira sozlesmesi|kiraci|kiralanan|tbk 315|tahliye)/,
            queries: [
                '"kira sozlesmesi"+"tbk 315"+"temerrut nedeniyle tahliye"',
                '"kiracinin temerrudu"+"tahliye"',
            ],
        },
        {
            test: /(arsa payi|eksik ifa|ayipli is|yuklenici|gec teslim)/,
            queries: [
                '"arsa payi karsiligi insaat"+"eksik ifa"',
                '"yuklenici"+"ayipli is"+"arsa payi"',
                '"gec teslim"+"arsa payi karsiligi insaat"',
            ],
        },
    ],
    gayrimenkul: [
        {
            test: /(muris muvazaasi|tapu iptali|tescil)/,
            queries: [
                '"muris muvazaasi"+"tapu iptali tescil"',
                '"tapu iptali"+"muris muvazaasi"',
            ],
        },
        {
            test: /(ortakligin giderilmesi|aynen taksim|izale-i suyu)/,
            queries: [
                '"ortakligin giderilmesi"+"aynen taksim"',
                '"izalei suyu"+"ortakligin giderilmesi"',
            ],
        },
        {
            test: /(ecrimisil|haksiz isgal|fuzuli isgal)/,
            queries: [
                '"ecrimisil"+"haksiz isgal"+"tasinmaz"',
                '"ecrimisil"+"haksiz isgal"+"fuzuli sagil"',
            ],
        },
        {
            test: /(elatmanin onlenmesi|el atmanin onlenmesi|sinir ihtilafi|fiili mudahale)/,
            queries: [
                '"elatmanin onlenmesi"+"haksiz mudahale"+"tasinmaz"',
                '"el atmanin onlenmesi"+"tapu"',
                '"muhdesatin kal i"+"elatmanin onlenmesi"',
            ],
        },
    ],
    miras: [
        {
            test: /(tenkis|sakli pay|vasiyetname|tereke|reddi miras|mirasin reddi)/,
            queries: [
                '"tenkis"+"sakli pay"+"miras"',
                '"vasiyetname"+"tereke"+"miras"',
                '"reddi miras"+"tereke"',
                '"mirasin reddi"+"tereke borclari"',
                '"reddi miras"+"murisin borclari"',
            ],
        },
    ],
    ticaret: [
        {
            test: /(genel kurul|anonim sirket|limited sirket|iptal|butlan|yokluk)/,
            queries: [
                '"genel kurul karari iptali"+"anonim sirket"',
                '"ttk"+"genel kurul"+"iptal"',
                '"butlan"+"genel kurul karari"',
            ],
        },
        {
            test: /(marka|iltibas|haksiz rekabet)/,
            queries: [
                '"marka hakki"+"iltibas"',
                '"haksiz rekabet"+"marka"',
            ],
        },
    ],
    tuketici: [
        {
            test: /(ayipli arac|ayipli mal|bedel iadesi|garanti|servis kayitlari)/,
            queries: [
                '"ayipli arac"+"bedel iadesi"',
                '"ayipli mal"+"garanti"',
                '"servis kayitlari"+"tuketici"',
            ],
        },
    ],
    idare: [
        {
            test: /(imar|yikim|belediye|ruhsat|idari islem iptali)/,
            queries: [
                '"imar para cezasi"+"yikim karari"+"idari islem iptali"',
                '"belediye"+"ruhsat"+"yikim karari"',
                '"danistay"+"imar"+"yikim"',
            ],
        },
        {
            test: /(disiplin cezasi|idari para cezasi)/,
            queries: [
                '"idari para cezasi"+"iptal davasi"',
                '"disiplin cezasi"+"idari yargi"',
            ],
        },
    ],
    anayasa: [
        {
            test: /(makul sure|yargilamanin uzun surmesi|gec yargilama)/,
            queries: [
                '"anayasa mahkemesi"+"makul sure"+"adil yargilanma"',
                '"bireysel basvuru"+"makul sure"',
                '"yargilamanin uzun surmesi"+"anayasa mahkemesi"',
            ],
        },
        {
            test: /(ifade ozgurlugu|dusunceyi aciklama|basin ozgurlugu|sosyal medya paylasimi)/,
            queries: [
                '"anayasa mahkemesi"+"ifade ozgurlugu"',
                '"bireysel basvuru"+"ifade ozgurlugu"+"ceza mahkumiyeti"',
                '"dusunceyi aciklama ve yayma ozgurlugu"+"anayasa mahkemesi"',
            ],
        },
    ],
};

const buildPlusJoinedPhraseVariant = (terms = []) =>
    dedupeList(terms)
        .map((term) => normalizeText(term))
        .filter(Boolean)
        .slice(0, 4)
        .map((term) => `"${term}"`)
        .join('+');

const TURKISH_ORTHOGRAPHY_WORDS = [
    ['ise', 'işe'],
    ['is', 'iş'],
    ['isci', 'işçi'],
    ['iscinin', 'işçinin'],
    ['iscilerin', 'işçilerin'],
    ['isveren', 'işveren'],
    ['isverenin', 'işverenin'],
    ['sozlesme', 'sözleşme'],
    ['sozlesmesi', 'sözleşmesi'],
    ['sozlesmesinin', 'sözleşmesinin'],
    ['feshedildigini', 'feshedildiğini'],
    ['dusukluk', 'düşüklük'],
    ['dusuklugu', 'düşüklüğü'],
    ['gecersiz', 'geçersiz'],
    ['gecersizligi', 'geçersizliği'],
    ['gerekcesiyle', 'gerekçesiyle'],
    ['alinmadan', 'alınmadan'],
    ['olcululuk', 'ölçülülük'],
    ['bosta', 'boşta'],
    ['ucreti', 'ücreti'],
    ['uyusturucu', 'uyuşturucu'],
    ['suphe', 'şüphe'],
    ['supheden', 'şüpheden'],
    ['sanik', 'sanık'],
    ['kullanici', 'kullanıcı'],
    ['tanik', 'tanık'],
    ['beyani', 'beyanı'],
    ['haksiz', 'haksız'],
    ['isgal', 'işgal'],
    ['ayip', 'ayıp'],
    ['ayipli', 'ayıplı'],
    ['arac', 'araç'],
    ['karsiligi', 'karşılığı'],
    ['insaat', 'inşaat'],
    ['yuklenici', 'yüklenici'],
    ['temerrudu', 'temerrüdü'],
    ['tazminati', 'tazminatı'],
    ['sure', 'süre'],
    ['makul', 'makul'],
];

const buildTurkishOrthographyQueryVariant = (query = '') => {
    const original = String(query || '');
    if (!original) return '';

    let restored = original;
    for (const [asciiWord, utf8Word] of TURKISH_ORTHOGRAPHY_WORDS) {
        restored = restored.replace(new RegExp(`\\b${asciiWord}\\b`, 'g'), utf8Word);
    }

    return restored !== original ? restored : '';
};

const expandWithTurkishOrthographyVariants = (queries = []) => {
    const expanded = [];
    const seen = new Set();
    const pushQuery = (query = '') => {
        const compact = String(query || '').replace(/\s+/g, ' ').trim();
        if (!compact || seen.has(compact)) return;
        seen.add(compact);
        expanded.push(compact);
    };

    for (const query of queries) {
        if (!query) continue;
        pushQuery(query);
        const utf8Variant = buildTurkishOrthographyQueryVariant(query);
        if (utf8Variant) pushQuery(utf8Variant);
    }
    return expanded;
};

const buildRelaxedLongformRecoveryQueries = (terms = [], options = {}) => {
    const normalizedTerms = dedupeList((Array.isArray(terms) ? terms : [])
        .map((term) => normalizeText(term))
        .filter(Boolean))
        .filter((term) => !isEvidenceHeavyRetrievalTerm(term, options))
        .filter((term) => term.split(/\s+/).filter(Boolean).length <= 5)
        .slice(0, 6);

    if (normalizedTerms.length < 2) return [];

    const pairs = [];
    for (let leftIndex = 0; leftIndex < normalizedTerms.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < normalizedTerms.length; rightIndex += 1) {
            const pair = [normalizedTerms[leftIndex], normalizedTerms[rightIndex]];
            const tokenCount = pair.join(' ').split(/\s+/).filter(Boolean).length;
            const coreHits = pair.filter((term) => LEGAL_RETRIEVAL_CORE_TOKEN_PATTERN.test(term)).length;
            const remedyOnlyHits = pair.filter((term) => isRemedyOnlyRetrievalTerm(term)).length;
            const leadAnchorBonus = leftIndex === 0 || rightIndex === 0 ? 30 : 0;
            pairs.push({
                pair,
                score: leadAnchorBonus + (coreHits * 24) - (remedyOnlyHits * 4) - Math.max(0, tokenCount - 5),
                distance: rightIndex - leftIndex,
                leftIndex,
                rightIndex,
            });
        }
    }

    pairs.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        if (left.distance !== right.distance) return left.distance - right.distance;
        if (left.leftIndex !== right.leftIndex) return left.leftIndex - right.leftIndex;
        return left.rightIndex - right.rightIndex;
    });

    const plainPairQueries = pairs
        .map(({ pair }) => pair.join(' '))
        .filter(Boolean);
    const structuredPairQueries = pairs
        .map(({ pair }) => buildStructuredQueryVariant(pair))
        .filter(Boolean);

    return dedupeList([
        ...plainPairQueries,
        ...structuredPairQueries,
    ]).slice(0, 8);
};

const LONGFORM_SINGLE_TOKEN_QUERY_ALLOWLIST = new Set([
    'ecrimisil',
    'konkordato',
    'meskeniyet',
    'istirdat',
    'muvazaa',
    'muvazaasi',
    'nafaka',
    'velayet',
    'tahliye',
    'tenkis',
    'yagma',
    'dolandiricilik',
]);

const isOverBroadLongformQuery = (query = '') => {
    const normalized = normalizeText(query);
    if (!normalized) return true;
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length !== 1) return false;
    const [token] = tokens;
    if (/\d/.test(token) || SHORT_LEGAL_TOKENS.has(token)) return false;
    return !LONGFORM_SINGLE_TOKEN_QUERY_ALLOWLIST.has(token);
};

const filterOverBroadLongformQueries = (queries = [], { longTextSemanticMode = false } = {}) => {
    const list = Array.isArray(queries) ? queries : [];
    if (!longTextSemanticMode) return list;
    return list.filter((query) => !isOverBroadLongformQuery(query));
};

const buildStatuteArticleAnchorQueries = ({
    rawText = '',
    querySeedText = '',
    packet = null,
    limit = 3,
} = {}) => {
    const normalized = normalizeText([
        rawText,
        querySeedText,
        packet?.searchSeedText,
        ...(Array.isArray(packet?.requiredConcepts) ? packet.requiredConcepts : []),
        ...(Array.isArray(packet?.supportConcepts) ? packet.supportConcepts : []),
    ].filter(Boolean).join(' '));
    const anchors = [];
    const seen = new Set();
    const addAnchor = (code = '', article = '') => {
        const normalizedCode = normalizeText(code);
        const normalizedArticle = normalizeText(article);
        if (!SHORT_LEGAL_TOKENS.has(normalizedCode) || !/^\d+[a-z]?$/.test(normalizedArticle)) return;
        const anchor = `${normalizedCode} ${normalizedArticle}`;
        if (seen.has(anchor)) return;
        seen.add(anchor);
        anchors.push(`"${anchor}"`);
    };

    for (const match of normalized.matchAll(/\b(tck|cmk|tbk|tmk|hmk|iik|ttk|vuk)\s*(\d{1,4}[a-z]?)\b/g)) {
        addAnchor(match[1], match[2]);
        if (anchors.length >= limit) break;
    }

    return anchors.slice(0, limit);
};

const buildCanonicalLongformCoreQueries = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    simpleTerms = [],
} = {}) => {
    const normalizedDomain = normalizeDomainId(primaryDomain, DEFAULT_DOMAIN_PROFILE_ID);
    if (normalizedDomain === 'ceza') return [];

    const normalizedText = normalizeText([rawText, querySeedText].filter(Boolean).join(' '));
    if (!normalizedText) return [];

    const normalizedTerms = dedupeList((Array.isArray(simpleTerms) ? simpleTerms : [])
        .map((term) => normalizeText(term))
        .filter(Boolean));
    const seedTokens = normalizeText(querySeedText)
        .split(/\s+/)
        .filter((token) =>
            token
            && token.length > 3
            && !QUERY_STOPWORDS.has(token)
            && !SIMPLE_LONGFORM_QUERY_STOPWORDS.has(token)
            && !/^(uzun|kisa|arama|emsal|karar|davaci|davali)$/i.test(token)
        );
    const topicTokens = dedupeList([
        ...seedTokens,
        ...normalizedTerms.flatMap((term) => term.split(/\s+/)),
    ])
        .filter((token) =>
            token.length > 3
            && !QUERY_STOPWORDS.has(token)
            && !SIMPLE_LONGFORM_QUERY_STOPWORDS.has(token)
            && !/^(fesih|feshi|feshin|iade|dava|davasi)$/i.test(token)
        )
        .slice(0, 3);

    const actionQualityTerms = [];
    const hasInvalidFesih =
        /\bfeshin\b.{0,80}\bgecersiz/.test(normalizedText)
        || /\bgecersiz\w*\b.{0,80}\bfesih\b/.test(normalizedText)
        || /\bfesih\b.{0,80}\bgecersiz/.test(normalizedText);

    if (hasInvalidFesih) actionQualityTerms.push('gecersiz fesih');

    const remedyAnchor = normalizedTerms.find((term) =>
        /\biade\b/.test(term)
        && !isEvidenceHeavyRetrievalTerm(term)
    );

    const variants = [];
    const pushUtfFirstVariant = (query = '') => {
        const compact = String(query || '').replace(/\s+/g, ' ').trim();
        if (!compact) return;
        const utf8Variant = buildTurkishOrthographyQueryVariant(compact);
        if (utf8Variant) variants.push(utf8Variant);
        variants.push(compact);
    };

    for (const actionQualityTerm of actionQualityTerms) {
        const topic = topicTokens.find((token) => !actionQualityTerm.includes(token));
        if (topic && remedyAnchor) {
            pushUtfFirstVariant(buildPlusJoinedPhraseVariant([actionQualityTerm, topic, remedyAnchor]));
        }
        if (topic) {
            pushUtfFirstVariant(`${actionQualityTerm} ${topic}`);
        }
        if (remedyAnchor) {
            pushUtfFirstVariant(buildPlusJoinedPhraseVariant([actionQualityTerm, remedyAnchor]));
        }
    }

    if (hasInvalidFesih && normalizedText.includes('performans dusuklugu')) {
        variants.push(buildPlusJoinedPhraseVariant(['gecersiz fesih', 'performans dusuklugu']));
    }

    if (normalizedText.includes('performans dusuklugu') && remedyAnchor) {
        pushUtfFirstVariant(buildPlusJoinedPhraseVariant(['performans dusuklugu', remedyAnchor]));
    }

    return dedupeList(variants.filter(Boolean)).slice(0, 5);
};

const getPacketSearchVariantQueries = (packet = null, limit = 3) =>
    dedupeList(
        (Array.isArray(packet?.searchVariants) ? packet.searchVariants : [])
            .map((variant) => (
                typeof variant === 'string'
                    ? variant
                    : variant?.query
            ))
            .map((query) => String(query || '').trim())
            .filter(Boolean)
    ).slice(0, limit);

const LEGAL_RETRIEVAL_CORE_TOKEN_PATTERN =
    /\b(tazminat|tazminati|iade|iadesi|donme|temerrut|temerrudu|ifa|ayip|ayipli|fesih|iptal|tescil|tahliye|alacak|rucu|muvazaa|muvazaasi|tenkis|nafaka|velayet|haciz|itiraz|tarhiyat|ceza|ihlal|kusur|sorumluluk)\b/;

const LEGAL_RETRIEVAL_REMEDY_TOKEN_PATTERN =
    /\b(tazminat|tazminati|iade|iadesi|donme|bedel|alacak|iptal|tahliye|tescil|rucu|tenkis|nafaka|haciz|tarhiyat)\b/;

const LEGAL_RETRIEVAL_EVIDENCE_TOKEN_PATTERN =
    /\b(rapor|raporu|raporunda|kayit|kaydi|kayitlari|belge|belgeleri|ihtarname|protokol|sozlesme|sozlesmesi|noter|ruhsat|tespit|bilirkisi|ekspertiz|delil|tutanak|beyan|beyani|dosya|hasar)\b/;

const LEGAL_RETRIEVAL_OBJECT_TOKEN_PATTERN =
    /\b(bagimsiz bolum|ortak alan|asansor|tesisat|arac|konut|tapu|belediye|proje|kullanici|satici|alici|davaci|davali)\b/;

const isEvidenceHeavyRetrievalTerm = (term = '', { preserveEvidence = false } = {}) => {
    if (preserveEvidence) return false;
    const normalized = normalizeText(term);
    if (!normalized) return false;
    return LEGAL_RETRIEVAL_EVIDENCE_TOKEN_PATTERN.test(normalized)
        && !LEGAL_RETRIEVAL_CORE_TOKEN_PATTERN.test(normalized);
};

const isRemedyOnlyRetrievalTerm = (term = '') => {
    const normalized = normalizeText(term);
    if (!normalized) return false;
    return LEGAL_RETRIEVAL_REMEDY_TOKEN_PATTERN.test(normalized)
        && !/\b(ayip|ayipli|temerrut|temerrudu|ifa|fesih|muvazaa|muvazaasi|kusur|sorumluluk|ihlal|ticaret|haksiz|gecikme|gec|genel kurul)\b/.test(normalized);
};

const buildRawConceptCoverageQueries = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    limit = 4,
} = {}) => {
    const normalizedDomain = normalizeDomainId(primaryDomain, DEFAULT_DOMAIN_PROFILE_ID);
    const normalizedRaw = normalizeText([rawText, querySeedText].filter(Boolean).join(' '));
    const primaryDomainKey = String(primaryDomain || '').trim();
    const isDomain = (...ids) => ids.includes(normalizedDomain) || ids.includes(primaryDomainKey);
    const terms = [];
    const addTerm = (value = '') => {
        const normalized = normalizeText(value);
        if (!normalized) return;
        terms.push(normalized);
    };

    if (isDomain('is_hukuku')) {
        if (/(fazla mesai|fazla calisma)/.test(normalizedRaw)) addTerm('fazla calisma');
        if (normalizedRaw.includes('270 saat')) addTerm('270 saat');
        if (/(iscinin onayi|isci onayi|onay)/.test(normalizedRaw)) addTerm('iscinin onayi');
        if (normalizedRaw.includes('serbest zaman')) addTerm('serbest zaman');
        if (normalizedRaw.includes('is kazasi')) addTerm('is kazasi');
        if (normalizedRaw.includes('meslek hastaligi')) addTerm('meslek hastaligi');
        if (normalizedRaw.includes('sgk')) addTerm('sgk');
        if (normalizedRaw.includes('rucu')) addTerm('rucu');
        if (normalizedRaw.includes('kusur orani')) addTerm('kusur orani');
    }

    if (isDomain('aile')) {
        if (normalizedRaw.includes('6284')) addTerm('6284');
        if (normalizedRaw.includes('uzaklastirma')) addTerm('uzaklastirma tedbiri');
        if (normalizedRaw.includes('ortak konut')) addTerm('ortak konut');
        if (normalizedRaw.includes('tedbir ihlali')) addTerm('tedbir ihlali');
        if (normalizedRaw.includes('zorlama hapsi')) addTerm('zorlama hapsi');
        if (normalizedRaw.includes('koruyucu tedbir')) addTerm('koruyucu tedbir');
    }

    if (isDomain('borclar')) {
        if (normalizedRaw.includes('arsa payi karsiligi insaat')) addTerm('arsa payi karsiligi insaat');
        if (normalizedRaw.includes('eksik ifa')) addTerm('eksik ifa');
        if (normalizedRaw.includes('ayipli is')) addTerm('ayipli is');
        if (normalizedRaw.includes('gecikme tazminati')) addTerm('gecikme tazminati');
    }

    if (isDomain('gayrimenkul')) {
        if (normalizedRaw.includes('ortakligin giderilmesi')) addTerm('ortakligin giderilmesi');
        if (normalizedRaw.includes('aynen taksim')) addTerm('aynen taksim');
        if (/(paydas|payli mulkiyet)/.test(normalizedRaw)) addTerm('paydas');
        if (normalizedRaw.includes('izalei suyu')) addTerm('izalei suyu');
    }

    if (isDomain('tuketici')) {
        if (normalizedRaw.includes('ayipli mal')) addTerm('ayipli mal');
        if (normalizedRaw.includes('secimlik hak')) addTerm('secimlik haklar');
        if (normalizedRaw.includes('bedel iadesi')) addTerm('bedel iadesi');
        if (normalizedRaw.includes('ucretsiz onarim')) addTerm('ucretsiz onarim');
    }

    const leadTerms = selectLeadRetrievalTerms(dedupeList(terms), 5, { preserveEvidence: normalizedDomain === 'ceza' });
    const variants = [];
    if (leadTerms.length >= 2) variants.push(buildPlusJoinedPhraseVariant(leadTerms.slice(0, 4)));
    if (leadTerms.length >= 3) variants.push(buildPlusJoinedPhraseVariant(leadTerms.slice(0, 3)));
    variants.push(...leadTerms.slice(0, 3).map((term) => buildExactKeywordVariant(term)));
    if (leadTerms.length >= 2) variants.push(leadTerms.slice(0, 5).join(' '));

    return dedupeList(variants.filter(Boolean)).slice(0, limit);
};

const scoreRetrievalTerm = (term = '', index = 0, { preserveEvidence = false } = {}) => {
    const normalized = normalizeText(term);
    if (!normalized) return Number.NEGATIVE_INFINITY;
    const tokens = normalized.split(/\s+/).filter(Boolean);
    let score = Math.max(0, 80 - index);

    if (tokens.length >= 2) score += 12;
    if (tokens.length >= 4) score -= 8;
    if (LEGAL_RETRIEVAL_CORE_TOKEN_PATTERN.test(normalized)) score += 52;
    if (LEGAL_RETRIEVAL_REMEDY_TOKEN_PATTERN.test(normalized)) score += 24;
    if (!preserveEvidence && LEGAL_RETRIEVAL_EVIDENCE_TOKEN_PATTERN.test(normalized)) score -= 48;
    if (LEGAL_RETRIEVAL_OBJECT_TOKEN_PATTERN.test(normalized)) score -= 18;
    if (isEvidenceHeavyRetrievalTerm(normalized, { preserveEvidence })) score -= 42;

    return score;
};

const rankRetrievalTerms = (terms = [], options = {}) =>
    dedupeList((Array.isArray(terms) ? terms : [])
        .map((term) => normalizeText(term))
        .filter(Boolean))
        .map((term, index) => ({
            term,
            index,
            score: scoreRetrievalTerm(term, index, options),
        }))
        .sort((left, right) => {
            if (right.score !== left.score) return right.score - left.score;
            return left.index - right.index;
        })
        .map((item) => item.term);

const selectLeadRetrievalTerms = (terms = [], limit = 4, options = {}) => {
    const normalizedTerms = dedupeList((Array.isArray(terms) ? terms : [])
        .map((term) => normalizeText(term))
        .filter(Boolean));
    const ranked = rankRetrievalTerms(terms, options);
    const coreTerms = ranked.filter((term) => !isEvidenceHeavyRetrievalTerm(term, options));
    const selectedBase = (coreTerms.length >= 2 ? coreTerms : ranked).slice(0, limit);
    const selected = selectedBase.length >= limit
        ? selectedBase
        : dedupeList([
            ...selectedBase,
            ...ranked.filter((term) => !selectedBase.includes(term)),
        ]).slice(0, limit);
    const firstNonEvidence = normalizedTerms.find((term) =>
        term
        && !isEvidenceHeavyRetrievalTerm(term, options)
        && (!LEGAL_RETRIEVAL_OBJECT_TOKEN_PATTERN.test(term) || LEGAL_RETRIEVAL_CORE_TOKEN_PATTERN.test(term))
    );
    const anchor = firstNonEvidence && !isRemedyOnlyRetrievalTerm(firstNonEvidence)
        ? firstNonEvidence
        : (
            normalizedTerms.find((term) =>
                term
                && LEGAL_RETRIEVAL_CORE_TOKEN_PATTERN.test(term)
                && !isRemedyOnlyRetrievalTerm(term)
                && !isEvidenceHeavyRetrievalTerm(term, options)
            )
            || firstNonEvidence
        );

    if (anchor && selected.length > 0) {
        const rest = selected
            .filter((term) => term !== anchor)
            .sort((left, right) => {
                const getLeadCategory = (term = '') => {
                    if (isEvidenceHeavyRetrievalTerm(term, options)) return 2;
                    if (isRemedyOnlyRetrievalTerm(term)) return 1;
                    return 0;
                };
                return getLeadCategory(left) - getLeadCategory(right);
            });
        return dedupeList([anchor, ...rest]).slice(0, limit);
    }

    return selected;
};

const buildPacketConceptQueries = (packet = null, limit = 4, options = {}) => {
    const required = rankRetrievalTerms(dedupePhraseChunks(packet?.requiredConcepts || [], 6), options).slice(0, 5);
    const support = rankRetrievalTerms(dedupePhraseChunks(packet?.supportConcepts || [], 8), options)
        .filter((term) => !isEvidenceHeavyRetrievalTerm(term, options))
        .slice(0, 5);
    const leadTerms = selectLeadRetrievalTerms([
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ], 4, options);
    const variants = [];

    if (leadTerms.length >= 2) {
        variants.push(buildPlusJoinedPhraseVariant(leadTerms));
    }

    if (leadTerms.length >= 3) {
        variants.push(buildPlusJoinedPhraseVariant(leadTerms.slice(0, 3)));
    }

    if (required.length >= 1 && support.length >= 1) {
        variants.push(buildPlusJoinedPhraseVariant([
            required[0],
            ...support.slice(0, 3),
        ]));
    }

    if (required.length >= 2 && support.length >= 1) {
        variants.push(buildPlusJoinedPhraseVariant([
            required[0],
            required[1],
            support[0],
        ]));
    }

    variants.push(
        ...required.slice(0, 3).map((concept) => buildExactKeywordVariant(concept)),
        ...support.slice(0, 2).map((concept) => buildExactKeywordVariant(concept))
    );

    return dedupeList(variants.filter(Boolean)).slice(0, limit);
};

const buildPacketSupportCoverageQueries = (packet = null, limit = 2, options = {}) => {
    const required = rankRetrievalTerms(dedupePhraseChunks(packet?.requiredConcepts || [], 4), options);
    const support = rankRetrievalTerms(dedupePhraseChunks(packet?.supportConcepts || [], 8), options)
        .filter((term) => !isEvidenceHeavyRetrievalTerm(term, options));
    const anchor = selectLeadRetrievalTerms(required, 1, options)[0] || normalizeText(packet?.searchSeedText || '');
    const variants = [];

    for (let index = 0; index < support.length; index += 3) {
        const terms = [
            anchor,
            ...support.slice(index, index + 3),
        ].filter(Boolean);
        const variant = buildPlusJoinedPhraseVariant(terms);
        if (variant) variants.push(variant);
    }

    return dedupeList(variants.filter(Boolean)).slice(0, limit);
};

const isLockedDomain = (primaryDomain = '') => DOMAIN_LOCKED_OVERRIDES.has(normalizeDomainId(primaryDomain, ''));

const buildSpecialRecallQueries = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    limit = 6,
} = {}) => {
    const contrastContext = buildContrastContext([rawText, querySeedText].filter(Boolean).join(' '));
    const normalizedRaw = contrastContext.affirmativeText || normalizeText([rawText, querySeedText].filter(Boolean).join(' '));
    const normalizedDomain = normalizeDomainId(primaryDomain, DEFAULT_DOMAIN_PROFILE_ID);
    const domainPackets = Array.isArray(SPECIAL_RECALL_PACKETS[normalizedDomain]) ? SPECIAL_RECALL_PACKETS[normalizedDomain] : [];

    return filterQueriesAgainstExcludedText(dedupeList(
        domainPackets
            .filter((packet) => packet?.test?.test(normalizedRaw))
            .flatMap((packet) => Array.isArray(packet?.queries) ? packet.queries : [])
            .filter(Boolean)
    ), contrastContext.excludedText).slice(0, Math.max(1, Number(limit) || 6));
};

const filterVariantsForLockedDomain = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    variants = [],
    fallbackVariants = [],
} = {}) => {
    if (!isLockedDomain(primaryDomain)) {
        return {
            variants: dedupeList((Array.isArray(variants) ? variants : []).filter(Boolean)),
            rejectedCount: 0,
        };
    }

    const lexicon = (DOMAIN_SAFE_VARIANT_LEXICON[primaryDomain] || []).map((item) => normalizeText(item)).filter(Boolean);
    const blockedTokens = (DOMAIN_BLOCKED_VARIANT_TOKENS[primaryDomain] || []).map((item) => normalizeText(item)).filter(Boolean);
    let rejectedCount = 0;

    const filtered = dedupeList((Array.isArray(variants) ? variants : []).filter(Boolean)).filter((variant) => {
        const normalized = normalizeText(variant);
        if (!normalized) {
            rejectedCount += 1;
            return false;
        }

        if (blockedTokens.some((token) => token && normalized.includes(token))) {
            rejectedCount += 1;
            return false;
        }

        if (lexicon.some((token) => token && normalized.includes(token))) return true;

        rejectedCount += 1;
        return false;
    });

    if (filtered.length > 0) {
        return { variants: filtered, rejectedCount };
    }

    return {
        variants: dedupeList((Array.isArray(fallbackVariants) ? fallbackVariants : []).filter(Boolean)),
        rejectedCount,
    };
};

const scoreQueryVariantCoreCoverage = ({
    query = '',
    packet = null,
    skillPlan = null,
} = {}) => {
    const normalizedQuery = normalizeText(query);
    const requiredConcepts = dedupeList([
        ...(Array.isArray(packet?.requiredConcepts) ? packet.requiredConcepts : []),
        ...(Array.isArray(skillPlan?.mustConcepts) ? skillPlan.mustConcepts : []),
        ...(Array.isArray(skillPlan?.retrievalConcepts) ? skillPlan.retrievalConcepts : []),
    ]).slice(0, 10);
    const supportConcepts = dedupeList([
        ...(Array.isArray(packet?.supportConcepts) ? packet.supportConcepts : []),
        ...(Array.isArray(skillPlan?.supportConcepts) ? skillPlan.supportConcepts : []),
    ]).slice(0, 8);
    const evidenceConcepts = dedupeList([
        ...(Array.isArray(packet?.evidenceConcepts) ? packet.evidenceConcepts : []),
        ...(Array.isArray(skillPlan?.evidenceConcepts) ? skillPlan.evidenceConcepts : []),
    ]).slice(0, 6);

    const matchedRequired = requiredConcepts.filter((concept) => conceptMatchesText(normalizedQuery, concept));
    const matchedSupport = supportConcepts.filter((concept) => conceptMatchesText(normalizedQuery, concept));
    const matchedEvidence = evidenceConcepts.filter((concept) => conceptMatchesText(normalizedQuery, concept));
    const score =
        (matchedRequired.length * 10)
        + (matchedSupport.length * 4)
        + (matchedEvidence.length * 2)
        + (requiredConcepts.length > 0 && matchedRequired.length === requiredConcepts.length ? 8 : 0)
        + (matchedRequired.length > 0 && matchedSupport.length > 0 ? 3 : 0);

    return {
        query,
        score,
        requiredConceptCount: requiredConcepts.length,
        supportConceptCount: supportConcepts.length,
        evidenceConceptCount: evidenceConcepts.length,
        matchedRequired,
        matchedSupport,
        matchedEvidence,
    };
};

const normalizeSuccessfulQueryVariant = ({
    entry = null,
    packet = null,
    skillPlan = null,
} = {}) => {
    if (!entry?.query) return null;
    const coverage = scoreQueryVariantCoreCoverage({
        query: entry.query,
        packet,
        skillPlan,
    });

    return {
        ...entry,
        coreCoverageScore: Number.isFinite(Number(entry.coreCoverageScore))
            ? Number(entry.coreCoverageScore)
            : coverage.score,
        matchedRequiredConcepts: Array.isArray(entry.matchedRequiredConcepts)
            ? entry.matchedRequiredConcepts
            : coverage.matchedRequired,
        matchedSupportConcepts: Array.isArray(entry.matchedSupportConcepts)
            ? entry.matchedSupportConcepts
            : coverage.matchedSupport,
        matchedEvidenceConcepts: Array.isArray(entry.matchedEvidenceConcepts)
            ? entry.matchedEvidenceConcepts
            : coverage.matchedEvidence,
    };
};

const selectBestSuccessfulQueryVariant = ({
    current = null,
    candidate = null,
    packet = null,
    skillPlan = null,
} = {}) => {
    const normalizedCandidate = normalizeSuccessfulQueryVariant({ entry: candidate, packet, skillPlan });
    if (!normalizedCandidate) {
        return normalizeSuccessfulQueryVariant({ entry: current, packet, skillPlan });
    }

    const normalizedCurrent = normalizeSuccessfulQueryVariant({ entry: current, packet, skillPlan });
    if (!normalizedCurrent) return normalizedCandidate;

    const coverageGap = Number(normalizedCandidate.coreCoverageScore || 0)
        - Number(normalizedCurrent.coreCoverageScore || 0);
    if (coverageGap !== 0) return coverageGap > 0 ? normalizedCandidate : normalizedCurrent;

    const candidateRequired = Array.isArray(normalizedCandidate.matchedRequiredConcepts)
        ? normalizedCandidate.matchedRequiredConcepts.length
        : 0;
    const currentRequired = Array.isArray(normalizedCurrent.matchedRequiredConcepts)
        ? normalizedCurrent.matchedRequiredConcepts.length
        : 0;
    if (candidateRequired !== currentRequired) {
        return candidateRequired > currentRequired ? normalizedCandidate : normalizedCurrent;
    }

    const countGap = Number(normalizedCandidate.resultCount || 0) - Number(normalizedCurrent.resultCount || 0);
    if (countGap !== 0) return countGap > 0 ? normalizedCandidate : normalizedCurrent;

    return Number(normalizedCandidate.order ?? Number.POSITIVE_INFINITY)
        < Number(normalizedCurrent.order ?? Number.POSITIVE_INFINITY)
        ? normalizedCandidate
        : normalizedCurrent;
};

const extractSimpleLongformTerms = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    packet = null,
} = {}) => {
    const contrastContext = buildContrastContext([rawText, querySeedText].filter(Boolean).join(' '));
    const normalizedRaw = contrastContext.affirmativeText || normalizeText([rawText, querySeedText].filter(Boolean).join(' '));
    const output = [];
    const addTerm = (value = '') => {
        const normalized = normalizeText(value);
        if (!normalized || SIMPLE_LONGFORM_QUERY_STOPWORDS.has(normalized)) return;
        output.push(normalized);
    };

    if (primaryDomain === 'ceza') {
        if (normalizedRaw.includes('tck 188')) addTerm('tck 188');
        if (normalizedRaw.includes('uyusturucu')) addTerm('uyusturucu madde ticareti');
        if (/(ticaret kasti|ticari kast)/.test(normalizedRaw)) addTerm('ticaret kasti');
        if (normalizedRaw.includes('tck 105')) addTerm('tck 105');
        if (normalizedRaw.includes('cinsel taciz')) addTerm('cinsel taciz');
        if (/(magdur beyani|magdur beyan)/.test(normalizedRaw)) addTerm('magdur beyani');
        if (/(dijital mesaj|mesaj delili|ekran goruntusu)/.test(normalizedRaw)) addTerm('dijital mesaj delili');
        if (/(kullanici tanik|tanik beyan)/.test(normalizedRaw)) addTerm('kullanici tanik beyani');
        if (/(kullanim siniri|kisisel kullanim|kullanmak icin bulundurma|tck 191)/.test(normalizedRaw)) addTerm('kullanim siniri');
        if (normalizedRaw.includes('materyal mukayese')) addTerm('materyal mukayese tutanagi');
        if (/(kriminal|uzmanlik raporu|bilirki)/.test(normalizedRaw)) addTerm('kriminal rapor');
        if (normalizedRaw.includes('hassas terazi')) addTerm('hassas terazi');
        if (normalizedRaw.includes('fiziki takip')) addTerm('fiziki takip');
        if (/(paketleme|paketlenmis|paket materyal|poset|folyo)/.test(normalizedRaw)) addTerm('paketleme materyali');
        if (/(?:ele gecirilen|ele gecen|ele gecmis|yakalanan).{0,40}(?:miktar|madde)|madde miktari/.test(normalizedRaw)) addTerm('ele gecirilen miktar');
        if (/(satis|satmak|satisi)/.test(normalizedRaw)) addTerm('uyusturucu satisi');
    }

    if (primaryDomain === 'aile') {
        const hasAile6284Intent = /(6284|uzaklastirma|tedbir ihlali|zorlama hapsi|koruyucu tedbir|onleyici tedbir)/.test(normalizedRaw);
        if (!hasAile6284Intent) {
            if (/(bosanma|evlilik birligi)/.test(normalizedRaw)) addTerm('bosanma');
            if (normalizedRaw.includes('velayet')) addTerm('velayet');
            if (normalizedRaw.includes('nafaka')) addTerm('nafaka');
            if (normalizedRaw.includes('kusur')) addTerm('kusur durumu');
            if (/(kisisel iliski|cocukla gorusme)/.test(normalizedRaw)) addTerm('kisisel iliski');
            if (/(mal rejimi|katilma alacagi|edinilmis mallara katilma)/.test(normalizedRaw)) addTerm('mal rejimi');
        }
        if (normalizedRaw.includes('6284')) addTerm('6284');
        if (/(uzaklastirma|tedbir ihlali|zorlama hapsi)/.test(normalizedRaw)) addTerm('uzaklastirma tedbiri');
        if (normalizedRaw.includes('zorlama hapsi')) addTerm('zorlama hapsi');
        if (normalizedRaw.includes('koruyucu tedbir')) addTerm('koruyucu tedbir');
        if (/(ortak konut|musterek konut)/.test(normalizedRaw)) addTerm('ortak konut');
    }

    if (primaryDomain === 'icra') {
        if (normalizedRaw.includes('itirazin iptali')) addTerm('itirazin iptali');
        if (normalizedRaw.includes('menfi tespit')) addTerm('menfi tespit');
        if (normalizedRaw.includes('iik 67')) addTerm('iik 67');
        if (normalizedRaw.includes('iik 72')) addTerm('iik 72');
        if (/(meskeniyet|haline munasip)/.test(normalizedRaw)) addTerm('meskeniyet');
        if (/(haczedilemezlik|haczedilemeyeceg)/.test(normalizedRaw)) addTerm('haczedilemezlik');
        if (normalizedRaw.includes('haline munasip')) addTerm('haline munasip ev');
        if (normalizedRaw.includes('cari hesap')) addTerm('cari hesap');
        if (normalizedRaw.includes('icra inkar tazminati')) addTerm('icra inkar tazminati');
    }

    if (primaryDomain === 'is_hukuku') {
        if (normalizedRaw.includes('ise iade')) addTerm('ise iade');
        if (normalizedRaw.includes('gecersiz fesih')) addTerm('gecersiz fesih');
        if (/(performans dusuklugu|performans yetersizligi|performans\w*\s+(?:nedeniyle|gerekcesiyle)?\s*fesih|performans iyilestirme)/.test(normalizedRaw)) addTerm('performans dusuklugu');
        if (/(objektif kriter|olculebilir kriter|performans kriter|karsilastirmali veri)/.test(normalizedRaw)) addTerm('objektif kriter');
        if (/(savunma alinmadan fesih|savunma almamis|savunma alinmam|savunmasi alinmam|savunma istemem)/.test(normalizedRaw)) addTerm('savunma alinmadan fesih');
        if (/(is guvencesi|gecerli neden|son care ilkesi|fesih sebebini somutlastir)/.test(normalizedRaw)) addTerm('is guvencesi');
        if (/(hakli fesih|haklı fesih)/.test(normalizedRaw)) addTerm('hakli fesih');
        if (/(kidem tazminati|kıdem tazminatı)/.test(normalizedRaw)) addTerm('kidem tazminati');
        if (/(mobbing|psikolojik taciz)/.test(normalizedRaw)) addTerm('mobbing');
        if (/(manevi tazminat)/.test(normalizedRaw)) addTerm('manevi tazminat');
        if (/(is kazasi|iş kazası)/.test(normalizedRaw)) addTerm('is kazasi');
        if (/(maluliyet|surekli is goremezlik|sürekli iş göremezlik)/.test(normalizedRaw)) addTerm('maluliyet');
        if (/(fazla mesai|fazla calisma)/.test(normalizedRaw)) addTerm('fazla calisma');
        if (normalizedRaw.includes('hizmet tespiti')) addTerm('hizmet tespiti');
        if (normalizedRaw.includes('sgk')) addTerm('sgk');
    }

    if (primaryDomain === 'borclar') {
        if (/(kira sozlesmesi|kiraci|kiralanan|tbk 315|tahliye)/.test(normalizedRaw)) addTerm('kira sozlesmesi');
        if (normalizedRaw.includes('tbk 315')) addTerm('tbk 315');
        if (normalizedRaw.includes('tahliye')) addTerm('tahliye');
        if (normalizedRaw.includes('eser sozlesmesi')) addTerm('eser sozlesmesi');
        if (/(bedel indirimi|onarim gideri)/.test(normalizedRaw)) addTerm('bedel indirimi');
        if (normalizedRaw.includes('arsa payi karsiligi insaat')) addTerm('arsa payi karsiligi insaat');
        if (/(kat karsiligi insaat|kat karşılığı inşaat)/.test(normalizedRaw)) addTerm('arsa payi karsiligi insaat');
        if (/(yuklenici|muteahhit|müteahhit)/.test(normalizedRaw)) addTerm('yuklenici temerrudu');
        if (/(bagimsiz bolum|bağımsız bölüm)/.test(normalizedRaw)) addTerm('bagimsiz bolum');
        if (/(eksik ifa|eksik imalat|eksik is|eksik iş)/.test(normalizedRaw)) addTerm('eksik ifa');
        if (normalizedRaw.includes('ayipli is')) addTerm('ayipli is');
        if (/(gecikme tazminati|geçikme tazminatı|gec teslim|geç teslim|kira kaybi|kira kaybı)/.test(normalizedRaw)) addTerm('gecikme tazminati');
    }

    if (primaryDomain === 'gayrimenkul') {
        if (normalizedRaw.includes('muris muvazaasi')) {
            addTerm('muris muvazaasi');
            addTerm('tapu iptali tescil');
        }
        if (normalizedRaw.includes('tapu iptali')) addTerm('tapu iptali tescil');
        if (normalizedRaw.includes('ortakligin giderilmesi')) addTerm('ortakligin giderilmesi');
        if (normalizedRaw.includes('aynen taksim')) addTerm('aynen taksim');
        if (normalizedRaw.includes('ecrimisil')) addTerm('ecrimisil');
        if (/(haksiz isgal|haksız işgal|fuzuli isgal|fuzuli işgal)/.test(normalizedRaw)) addTerm('haksiz isgal');
        if (normalizedRaw.includes('intifadan men')) addTerm('intifadan men');
        if (/(elatmanin onlenmesi|el atmanin onlenmesi)/.test(normalizedRaw)) addTerm('elatmanin onlenmesi');
    }

    if (primaryDomain === 'miras') {
        if (normalizedRaw.includes('muris muvazaasi')) addTerm('muris muvazaasi');
        if (normalizedRaw.includes('tenkis')) addTerm('tenkis');
        if (normalizedRaw.includes('sakli pay')) addTerm('sakli pay');
        if (normalizedRaw.includes('vasiyetname')) addTerm('vasiyetname');
        if (normalizedRaw.includes('tereke')) addTerm('tereke');
        if (/(mirasin reddi|reddi miras)/.test(normalizedRaw)) addTerm('mirasin reddi');
        if (/(murisin borclari|muris borcu|tereke borcu|tereke borclari)/.test(normalizedRaw)) addTerm('tereke borclari');
    }

    if (primaryDomain === 'anayasa') {
        if (/(anayasa mahkemesi)/.test(normalizedRaw)) addTerm('anayasa mahkemesi');
        if (/(bireysel basvuru)/.test(normalizedRaw)) addTerm('bireysel basvuru');
        if (/(norm denetimi)/.test(normalizedRaw)) addTerm('norm denetimi');
        if (/(belirlilik ilkesi)/.test(normalizedRaw)) addTerm('belirlilik ilkesi');
        if (/(esitlik ilkesi)/.test(normalizedRaw)) addTerm('esitlik ilkesi');
        if (/(makul sure|makul süre)/.test(normalizedRaw)) addTerm('makul sure');
        if (/(ifade ozgurlugu|ifade özgürlüğü)/.test(normalizedRaw)) addTerm('ifade ozgurlugu');
        if (/(adil yargilanma|adil yargılanma)/.test(normalizedRaw)) addTerm('adil yargilanma');
    }

    if (primaryDomain === 'ticaret') {
        if (normalizedRaw.includes('marka')) addTerm('marka hakki');
        if (normalizedRaw.includes('iltibas')) addTerm('iltibas');
        if (normalizedRaw.includes('haksiz rekabet')) addTerm('haksiz rekabet');
        if (normalizedRaw.includes('genel kurul')) addTerm('genel kurul karari iptali');
        if (normalizedRaw.includes('pay sahipligi')) addTerm('pay sahipligi');
        if (/(cagri usulsuzlugu|usulsuz cagri)/.test(normalizedRaw)) addTerm('cagri usulsuzlugu');
        if (normalizedRaw.includes('konkordato')) addTerm('konkordato');
    }

    if (primaryDomain === 'tuketici') {
        if (normalizedRaw.includes('ayipli mal')) addTerm('ayipli mal');
        if (normalizedRaw.includes('ayipli arac')) addTerm('ayipli arac');
        if (normalizedRaw.includes('gizli ayip')) addTerm('gizli ayip');
        if (normalizedRaw.includes('bedel iadesi')) addTerm('bedel iadesi');
        if (normalizedRaw.includes('servis kayitlari')) addTerm('servis kayitlari');
        if (normalizedRaw.includes('konut gec teslim')) addTerm('konut gec teslim');
        if (normalizedRaw.includes('on odemeli konut')) addTerm('on odemeli konut');
        if (normalizedRaw.includes('cezai sart')) addTerm('cezai sart');
        if (normalizedRaw.includes('kira kaybi')) addTerm('kira kaybi');
    }

    if (primaryDomain === 'idare') {
        if (normalizedRaw.includes('kamu ihalesi')) addTerm('kamu ihalesi');
        if (normalizedRaw.includes('asiri dusuk teklif')) addTerm('asiri dusuk teklif');
        if (normalizedRaw.includes('ihale disi birakma')) addTerm('ihale disi birakma');
        if (/(ihale kararinin iptali|ihale karari iptali)/.test(normalizedRaw)) addTerm('ihale kararinin iptali');
        if (normalizedRaw.includes('yaklasik maliyet')) addTerm('yaklasik maliyet');
        if (normalizedRaw.includes('yasaklama karari')) addTerm('yasaklama karari');
        if (normalizedRaw.includes('657')) addTerm('657 disiplin cezasi');
        if (normalizedRaw.includes('imar para cezasi')) addTerm('imar para cezasi');
        if (normalizedRaw.includes('yikim karari')) addTerm('yikim karari');
        if (normalizedRaw.includes('disiplin cezasi')) addTerm('disiplin cezasi');
        if (normalizedRaw.includes('savunma hakki')) addTerm('savunma hakki');
        if (normalizedRaw.includes('iptal')) addTerm('idari islem iptali');
    }

    if (primaryDomain === 'vergi') {
        if (normalizedRaw.includes('sahte fatura')) addTerm('sahte fatura');
        if (normalizedRaw.includes('sahte belge')) addTerm('sahte belge');
        if (normalizedRaw.includes('muhteviyati itibariyla yaniltici belge')) addTerm('muhteviyati itibariyla yaniltici belge');
        if (normalizedRaw.includes('gumruk kiymeti')) addTerm('gumruk kiymeti');
        if (normalizedRaw.includes('royalti odemesi')) addTerm('royalti odemesi');
        if (normalizedRaw.includes('ithalat vergileri')) addTerm('ithalat vergileri');
        if (normalizedRaw.includes('4458')) addTerm('4458 sayili gumruk kanunu');
        if (normalizedRaw.includes('vergi ziya')) addTerm('vergi ziyai cezasi');
        if (normalizedRaw.includes('resen tarh')) addTerm('resen tarh');
        if (normalizedRaw.includes('defter ibraz')) addTerm('defter ibraz etmeme');
        if (/(kdv indirimi|kdv indirimleri|kdv indirim)/.test(normalizedRaw)) addTerm('kdv indirimi');
        if (normalizedRaw.includes('kdv')) addTerm('katma deger vergisi');
        if (normalizedRaw.includes('kurumlar vergisi')) addTerm('kurumlar vergisi');
        if (normalizedRaw.includes('uzlasma')) addTerm('uzlasma');
    }

    [
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ].forEach((term) => addTerm(term));

    return dedupeList(output).slice(0, 12);
};

const buildSimpleLongformVariants = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    packet = null,
} = {}) => {
    const simpleTerms = selectLeadRetrievalTerms(extractSimpleLongformTerms({
        primaryDomain,
        rawText,
        querySeedText,
        packet,
    }), 5, { preserveEvidence: primaryDomain === 'ceza' });
    const variants = [];

    if (simpleTerms.length >= 2) variants.push(buildPlusJoinedPhraseVariant(simpleTerms));
    if (simpleTerms.length >= 3) variants.push(buildPlusJoinedPhraseVariant(simpleTerms.slice(0, 3)));
    if (simpleTerms.length >= 2) variants.push(buildStructuredQueryVariant(simpleTerms.slice(0, 3)));
    if (simpleTerms.length > 0) variants.push(simpleTerms.join(' '));

    return dedupeList(variants.filter(Boolean)).slice(0, 4);
};

const buildRawPhraseFirstVariants = ({
    rawText = '',
    querySeedText = '',
} = {}) => {
    const phraseChunks = dedupePhraseChunks([
        ...extractOperatorPhraseChunks(rawText),
        ...extractOperatorPhraseChunks(querySeedText),
        ...extractArticlePhraseChunks(rawText),
        ...extractArticlePhraseChunks(querySeedText),
    ], 5).filter(Boolean);

    if (phraseChunks.length === 0) return [];

    return dedupeList([
        buildPlusJoinedPhraseVariant(phraseChunks.slice(0, 4)),
        buildPlusJoinedPhraseVariant(phraseChunks.slice(0, 3)),
        ...phraseChunks.slice(0, 3).map((chunk) => buildExactPhraseQuery(chunk)),
        buildStructuredQueryVariant(phraseChunks.slice(0, 3)),
        phraseChunks.join(' '),
    ].filter(Boolean)).slice(0, 5);
};

const buildExactKeywordVariant = (value = '') => {
    const normalized = normalizeText(value);
    if (!normalized) return '';
    const tokenCount = normalized.split(/\s+/).filter(Boolean).length;
    if (tokenCount === 0 || tokenCount > 5) return '';
    return buildExactPhraseQuery(normalized);
};

const buildUnifiedRetrievalQueries = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    packet = null,
    phaseOneQueries = [],
    phaseTwoQueries = [],
    queryVariants = [],
    userRole = '',
} = {}) => {
    const contrastContext = buildContrastContext([rawText, querySeedText].filter(Boolean).join(' '));
    const contrastAwareRawText = contrastContext.affirmativeText || rawText;
    const filterContrastQueries = (queries = []) => filterQueriesAgainstExcludedText(queries, contrastContext.excludedText);
    const normalizedRaw = contrastContext.affirmativeText || normalizeText([rawText, querySeedText].filter(Boolean).join(' '));
    const cezaEvidenceSourceText = normalizeText(querySeedText) || normalizedRaw;
    const evidenceAwareRawText = primaryDomain === 'ceza' && normalizeText(querySeedText)
        ? querySeedText
        : contrastAwareRawText;
    const preserveEvidenceRetrieval = primaryDomain === 'ceza';
    const simpleTerms = selectLeadRetrievalTerms(extractSimpleLongformTerms({
        primaryDomain,
        rawText: evidenceAwareRawText,
        querySeedText: '',
        packet,
    }), preserveEvidenceRetrieval ? 6 : 4, { preserveEvidence: preserveEvidenceRetrieval });

    const individualClauseQueries = simpleTerms.map((term) => {
        const normalized = normalizeText(term);
        if (!normalized) return '';
        return (normalized.includes(' ') || /\d/.test(normalized))
            ? `"${normalized}"`
            : normalized;
    }).filter(Boolean);

    const domainRecallQueries = [];
    const longTextSemanticMode = ['long_fact', 'case_file', 'document_style'].includes(
        String(packet?.queryMode || '').trim().toLowerCase()
    ) || String(rawText || '').length >= 700;
    const specialRecallQueries = isManualRecallEnabled()
        ? buildSpecialRecallQueries({
            primaryDomain,
            rawText: evidenceAwareRawText,
            querySeedText: '',
            limit: longTextSemanticMode ? 12 : 6,
        })
        : [];
    const cezaDefenseIntent = primaryDomain === 'ceza'
        && hasCezaDrugPossessionDefenseIntent({ querySeedText, rawText: contrastAwareRawText });
    const cezaDefenseRecallQueries = isManualRecallEnabled() && cezaDefenseIntent
        ? buildCezaDefenseOutcomeVariants({ querySeedText, rawText: querySeedText }).slice(0, 5)
        : [];
    const packetSearchVariantQueries = getPacketSearchVariantQueries(packet, 3);
    const packetConceptQueries = buildPacketConceptQueries(packet, 3, { preserveEvidence: preserveEvidenceRetrieval });
    const packetSupportCoverageQueries = buildPacketSupportCoverageQueries(packet, 2, { preserveEvidence: preserveEvidenceRetrieval });
    const statuteAnchorQueries = buildStatuteArticleAnchorQueries({
        rawText: contrastAwareRawText,
        querySeedText,
        packet,
        limit: 3,
    });
    const canonicalLongformCoreQueries = buildCanonicalLongformCoreQueries({
        primaryDomain,
        rawText: evidenceAwareRawText,
        querySeedText,
        simpleTerms,
    });
    const shortConceptCoverageMode =
        String(evidenceAwareRawText || '').length <= 220
        && String(querySeedText || evidenceAwareRawText || '').length <= 220;
    const rawConceptCoverageQueries = shortConceptCoverageMode
        ? buildRawConceptCoverageQueries({
            primaryDomain,
            rawText: evidenceAwareRawText,
            querySeedText,
            limit: 4,
        })
        : [];
    const cezaEventCoverageQueries = [];
    if (primaryDomain === 'ceza' && cezaEvidenceSourceText.includes('uyusturucu')) {
        const eventTerms = ['uyusturucu madde ticareti'];
        if (cezaEvidenceSourceText.includes('hassas terazi')) eventTerms.push('hassas terazi');
        if (cezaEvidenceSourceText.includes('fiziki takip')) eventTerms.push('fiziki takip');
        if (/(kullanici tanik|tanik beyan)/.test(cezaEvidenceSourceText)) eventTerms.push('kullanici tanik beyani');
        if (/(satis|satmak|satisi)/.test(cezaEvidenceSourceText)) eventTerms.push('uyusturucu satisi');
        if (/(paketleme|paketlenmis|paket materyal|poset|folyo)/.test(cezaEvidenceSourceText)) eventTerms.push('paketleme materyali');
        if (/(?:ele gecirilen|ele gecen|ele gecmis|yakalanan).{0,40}(?:miktar|madde)|madde miktari/.test(cezaEvidenceSourceText)) eventTerms.push('ele gecirilen miktar');
        if (eventTerms.includes('hassas terazi')) {
            cezaEventCoverageQueries.push(buildPlusJoinedPhraseVariant(['uyusturucu madde ticareti', 'hassas terazi']));
        }
        if (eventTerms.includes('fiziki takip')) {
            cezaEventCoverageQueries.push(buildPlusJoinedPhraseVariant(['uyusturucu madde ticareti', 'fiziki takip']));
        }
        if (eventTerms.includes('kullanici tanik beyani')) {
            cezaEventCoverageQueries.push(buildPlusJoinedPhraseVariant(['uyusturucu madde ticareti', 'kullanici tanik beyani']));
        }
        if (eventTerms.length > 2) {
            cezaEventCoverageQueries.push(buildPlusJoinedPhraseVariant(eventTerms.slice(0, 4)));
        }
    }
    const queryProfile = buildLegalQueryProfile({
        primaryDomain,
        rawText: contrastAwareRawText,
        querySeedText: '',
        caseType: packet?.caseType || '',
        packet,
        userRole,
    });
    const profileQueries = Array.isArray(queryProfile?.queryVariants) ? queryProfile.queryVariants : [];
    const concreteCezaEvidenceFilters = [
        ['hassas terazi', /hassas terazi/],
        ['terazi', /terazi/],
        ['fiziki takip', /fiziki takip/],
        ['kullanici tanik', /(kullanici tanik|tanik beyan)/],
        ['paketleme', /(paketleme|paketlenmis|paket materyal|poset|folyo)/],
        ['ele gecirilen miktar', /(?:ele gecirilen|ele gecen|ele gecmis|yakalanan).{0,40}(?:miktar|madde)|madde miktari/],
    ];
    const filteredProfileQueries = primaryDomain === 'ceza'
        ? profileQueries.filter((query) => {
            const normalizedQuery = normalizeText(query);
            return !concreteCezaEvidenceFilters.some(([term, rawPattern]) =>
                normalizedQuery.includes(term) && !rawPattern.test(cezaEvidenceSourceText)
            );
        })
        : profileQueries;

    if (isManualRecallEnabled() && primaryDomain === 'ceza' && cezaEvidenceSourceText.includes('uyusturucu')) {
        if (cezaDefenseRecallQueries.length === 0) {
            domainRecallQueries.push('"uyusturucu madde ticareti"+"kullanici tanik beyani"+"materyal mukayese tutanagi"');
            domainRecallQueries.push('"tck 188"+"ticaret kasti"+"kullanici tanik beyani"');
        }
        if (/(hassas terazi|paketleme|fiziki takip)/.test(cezaEvidenceSourceText)) {
            domainRecallQueries.push('"uyusturucu madde ticareti"+"hassas terazi"+"fiziki takip"');
            domainRecallQueries.push('"uyusturucu madde ticareti"+"hassas terazi"+"paketleme"');
        }
        if (/(kullanici tanik|tanik beyani|fiziki takip)/.test(cezaEvidenceSourceText)) {
            domainRecallQueries.push('"uyusturucu madde ticareti"+"kullanici tanik"+"fiziki takip"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'aile' && !/(6284|uzaklastirma|tedbir ihlali|zorlama hapsi|koruyucu tedbir|onleyici tedbir)/.test(normalizedRaw) && /bosanma|velayet|nafaka/.test(normalizedRaw)) {
        domainRecallQueries.push('"bosanma"+"velayet"+"nafaka"+"kusur durumu"');
        domainRecallQueries.push('"bosanma"+"cocugun ustun yarari"+"kisisel iliski"');
        domainRecallQueries.push('"yoksulluk nafakasi"+"istirak nafakasi"+"velayet"');
        domainRecallQueries.push('"bosanma"+"nafaka"+"aile mahkemesi"');
    }

    if (isManualRecallEnabled() && primaryDomain === 'idare' && /imar|yikim|iptal|belediye/.test(normalizedRaw)) {
        domainRecallQueries.push('"imar para cezasi"+"yikim karari"+"idari islem iptali"');
        domainRecallQueries.push('"belediye"+"ruhsat"+"yikim karari"');
        domainRecallQueries.push('"danistay"+"imar"+"yikim"');
    }

    if (isManualRecallEnabled() && primaryDomain === 'vergi') {
        if (/(sahte fatura|sahte belge|muhteviyati itibariyla yaniltici belge)/.test(normalizedRaw)) {
            domainRecallQueries.push('"sahte fatura"+"vergi ziyai cezasi"+"tarhiyatin iptali"');
            domainRecallQueries.push('"sahte belge"+"vergi inceleme raporu"+"tarhiyat"');
            domainRecallQueries.push('"muhteviyati itibariyla yaniltici belge"+"kdv"+"kurumlar vergisi"');
        }
        if (/(resen tarh|defter ibraz|zayi belgesi)/.test(normalizedRaw)) {
            domainRecallQueries.push('"resen tarh"+"defter ibraz etmeme"+"vergi inceleme raporu"');
            domainRecallQueries.push('"defter ibraz etmeme"+"tarhiyatin iptali"+"vergi mahkemesi"');
        }
        if (/(uzlasma|ceza ihbarnamesi|odeme emri|kdv|kurumlar vergisi|gelir vergisi)/.test(normalizedRaw)) {
            domainRecallQueries.push('"uzlasma"+"vergi cezasi"+"ceza ihbarnamesi"');
            domainRecallQueries.push('"katma deger vergisi"+"tarhiyatin iptali"+"danistay"');
            domainRecallQueries.push('"kurumlar vergisi"+"vergi mahkemesi"+"danistay"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'is_hukuku') {
        if (/(hakli fesih|kidem tazminati|ihbar tazminati|fazla mesai|yillik izin)/.test(normalizedRaw)) {
            domainRecallQueries.push('"hakli fesih"+"kidem tazminati"+"fazla mesai"');
            domainRecallQueries.push('"kidem tazminati"+"yillik izin"+"isci feshi"');
        }
        if (/(mobbing|psikolojik taciz|manevi tazminat)/.test(normalizedRaw)) {
            domainRecallQueries.push('"mobbing"+"manevi tazminat"+"psikolojik taciz"');
            domainRecallQueries.push('"mobbing"+"isverenin gozetim borcu"');
        }
        if (/(is kazasi|surekli is goremezlik|maluliyet|is guvenligi)/.test(normalizedRaw)) {
            domainRecallQueries.push('"is kazasi"+"maddi manevi tazminat"+"maluliyet"');
            domainRecallQueries.push('"is guvenligi"+"is kazasi"+"surekli is goremezlik"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'borclar' && /(arsa payi karsiligi insaat|kat karsiligi insaat|yuklenici|muteahhit|eksik ifa|eksik imalat|gecikme tazminati|gec teslim)/.test(normalizedRaw)) {
        domainRecallQueries.push('"arsa payi karsiligi insaat"+"yuklenici temerrudu"+"gecikme tazminati"');
        domainRecallQueries.push('"arsa payi karsiligi insaat"+"eksik ifa"+"ayipli is"');
        domainRecallQueries.push('"kat karsiligi insaat"+"bagimsiz bolum"+"gec teslim"');
        domainRecallQueries.push('"yuklenici"+"eksik imalat"+"gecikme tazminati"');
    }

    if (isManualRecallEnabled() && primaryDomain === 'gayrimenkul') {
        if (/(ecrimisil|haksiz isgal|fuzuli isgal)/.test(normalizedRaw)) {
            domainRecallQueries.push('"ecrimisil"+"haksiz isgal"+"tasinmaz"');
            domainRecallQueries.push('"ecrimisil"+"fuzuli isgal"');
        }
        if (/(elatmanin onlenmesi|el atmanin onlenmesi|sinir ihtilafi|fiili mudahale)/.test(normalizedRaw)) {
            domainRecallQueries.push('"elatmanin onlenmesi"+"muhdesatin kal i"+"tasinmaz"');
            domainRecallQueries.push('"elatmanin onlenmesi"+"haksiz mudahale"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'miras' && /(reddi miras|mirasin reddi|tereke borc|murisin borc)/.test(normalizedRaw)) {
        domainRecallQueries.push('"reddi miras"+"tereke borclari"+"miras"');
        domainRecallQueries.push('"mirasin reddi"+"murisin borclari"');
    }

    if (isManualRecallEnabled() && primaryDomain === 'anayasa') {
        if (/(makul sure|yargilamanin uzun surmesi|adil yargilanma)/.test(normalizedRaw)) {
            domainRecallQueries.push('"anayasa mahkemesi"+"makul sure"+"bireysel basvuru"');
            domainRecallQueries.push('"makul sure"+"adil yargilanma hakki"');
        }
        if (/(ifade ozgurlugu|sosyal medya paylasim|elestiri|hakaret ayrimi)/.test(normalizedRaw)) {
            domainRecallQueries.push('"anayasa mahkemesi"+"ifade ozgurlugu"+"sosyal medya"');
            domainRecallQueries.push('"ifade ozgurlugu"+"elestiri hakaret ayrimi"');
        }
    }

    const intentTermsForSpecialLead = dedupeList([
        querySeedText,
        ...(Array.isArray(packet?.requiredConcepts) ? packet.requiredConcepts : []),
        packet?.searchSeedText,
    ]).map((item) => normalizeText(item)).filter(Boolean);
    const scoreSpecialLeadQuery = (query = '') => {
        const normalizedQuery = normalizeText(query);
        if (!normalizedQuery) return 0;
        return intentTermsForSpecialLead.reduce((score, term) => {
            if (!term) return score;
            if (normalizedQuery.includes(term)) return score + 3;
            const tokenHits = term
                .split(/\s+/)
                .filter((token) => token.length > 2 && normalizedQuery.includes(token)).length;
            return score + Math.min(2, tokenHits);
        }, 0);
    };

    const profileLeadQueries = longTextSemanticMode ? filteredProfileQueries : [];
    const profileRecallQueries = longTextSemanticMode ? [] : filteredProfileQueries;
    const specialLeadQueries = longTextSemanticMode
        ? specialRecallQueries.slice().sort((left, right) => scoreSpecialLeadQuery(right) - scoreSpecialLeadQuery(left))
        : [];
    const specialRecallTailQueries = longTextSemanticMode ? [] : specialRecallQueries;
    const semanticLeadQueries = [
        ...rawConceptCoverageQueries,
        ...canonicalLongformCoreQueries,
        ...cezaEventCoverageQueries,
        ...packetConceptQueries,
        ...packetSupportCoverageQueries,
        ...packetSearchVariantQueries,
        ...statuteAnchorQueries,
        buildPlusJoinedPhraseVariant(simpleTerms),
        buildPlusJoinedPhraseVariant(simpleTerms.slice(0, 3)),
        ...individualClauseQueries.slice(0, 2),
        ...profileLeadQueries,
        ...specialLeadQueries,
    ].filter(Boolean);
    const recallQueries = [
        ...profileRecallQueries,
        ...specialRecallTailQueries,
        ...domainRecallQueries,
    ];
    const plannerQueries = [
        ...(Array.isArray(phaseOneQueries) ? phaseOneQueries.slice(0, 3) : []),
        ...(Array.isArray(phaseTwoQueries) ? phaseTwoQueries.slice(0, 2) : []),
        ...(Array.isArray(queryVariants) ? queryVariants.slice(0, 3) : []),
    ];
    const domainSafePlannerQueries = filterVariantsForLockedDomain({
        primaryDomain,
        variants: plannerQueries,
        fallbackVariants: [],
    }).variants;
    const semanticIntentTokenSet = new Set(
        normalizeText([
            contrastAwareRawText,
            querySeedText,
            packet?.searchSeedText,
            ...(Array.isArray(packet?.requiredConcepts) ? packet.requiredConcepts : []),
            ...(Array.isArray(packet?.supportConcepts) ? packet.supportConcepts : []),
        ].filter(Boolean).join(' '))
            .split(/\s+/)
            .filter((token) => token && !QUERY_STOPWORDS.has(token) && isQuerySignalToken(token))
    );
    const querySharesSemanticIntent = (query = '') => {
        if (semanticIntentTokenSet.size === 0) return true;
        return normalizeText(query)
            .split(/\s+/)
            .some((token) => semanticIntentTokenSet.has(token));
    };
    const semanticPlannerQueries = longTextSemanticMode
        ? domainSafePlannerQueries.filter(querySharesSemanticIntent)
        : domainSafePlannerQueries;
    const hasConcreteCezaEvidenceContext = primaryDomain === 'ceza'
        && /(fiziki takip|hassas terazi|kullanici tanik|tanik beyan|paketleme|paketlenmis|ele gecirilen|ele gecen|madde miktari)/.test(cezaEvidenceSourceText);

    const unifiedSeedQueries = dedupeList((longTextSemanticMode || hasConcreteCezaEvidenceContext
        ? [
            ...semanticLeadQueries,
            ...cezaDefenseRecallQueries,
            ...recallQueries,
            ...filterContrastQueries(semanticPlannerQueries),
        ]
        : [
            ...cezaDefenseRecallQueries,
            ...recallQueries,
            ...semanticLeadQueries,
            ...filterContrastQueries(semanticPlannerQueries),
        ]).filter(Boolean));
    const contrastFilteredUnifiedQueries = filterContrastQueries(unifiedSeedQueries);
    const unifiedQueries = primaryDomain === 'ceza'
        ? filterOverBroadLongformQueries(contrastFilteredUnifiedQueries, { longTextSemanticMode })
        : filterOverBroadLongformQueries(
            expandWithTurkishOrthographyVariants(contrastFilteredUnifiedQueries),
            { longTextSemanticMode }
        );
    const domainCleanQueries = filterQueriesForPrimaryDomain(unifiedQueries, primaryDomain);
    const prioritizedDomainCleanQueries = primaryDomain === 'ceza'
        ? domainCleanQueries
        : dedupeList([
            ...rawConceptCoverageQueries,
            ...domainCleanQueries,
        ]);

    if (primaryDomain === 'anayasa') {
        return prioritizedDomainCleanQueries
            .filter((query) => !/(birden fazla kisiye|ayni anda|tek eylem)/i.test(normalizeText(query)))
            .slice(0, 8);
    }

    return prioritizedDomainCleanQueries.slice(0, SIMPLE_UNIFIED_RETRIEVAL_QUERY_LIMIT);
};

const buildZeroResultRecoveryQueries = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    rawText = '',
    querySeedText = '',
    packet = null,
    userRole = '',
} = {}) => {
    const contrastContext = buildContrastContext([rawText, querySeedText].filter(Boolean).join(' '));
    const contrastAwareRawText = contrastContext.affirmativeText || rawText;
    const filterContrastQueries = (queries = []) => filterQueriesAgainstExcludedText(queries, contrastContext.excludedText);
    const preserveEvidenceRetrieval = primaryDomain === 'ceza';
    const extractedSimpleTerms = extractSimpleLongformTerms({
        primaryDomain,
        rawText: contrastAwareRawText,
        querySeedText: '',
        packet,
    });
    const simpleTerms = selectLeadRetrievalTerms(extractedSimpleTerms, 5, { preserveEvidence: preserveEvidenceRetrieval });
    const recoverySeedTerms = dedupeList([
        extractedSimpleTerms[0],
        ...simpleTerms,
    ].filter(Boolean));
    const normalizedRaw = contrastContext.affirmativeText || normalizeText([rawText, querySeedText].filter(Boolean).join(' '));
    const queryProfile = buildLegalQueryProfile({
        primaryDomain,
        rawText: contrastAwareRawText,
        querySeedText: '',
        caseType: packet?.caseType || '',
        packet,
        userRole,
    });
    const broadRecoveryQueries = [];
    if (isManualRecallEnabled() && primaryDomain === 'ceza' && normalizedRaw.includes('uyusturucu')) {
        broadRecoveryQueries.push('uyusturucu madde ticareti');
        broadRecoveryQueries.push('tck 188');
    }
    if (isManualRecallEnabled() && primaryDomain === 'is_hukuku' && /(sgk|rucu|is kazasi)/.test(normalizedRaw)) {
        broadRecoveryQueries.push('sgk rucu');
        broadRecoveryQueries.push('is kazasi');
    }
    if (isManualRecallEnabled() && primaryDomain === 'borclar' && /(arsa payi karsiligi insaat|kat karsiligi insaat|yuklenici|eksik ifa|ayipli is|gecikme tazminati)/.test(normalizedRaw)) {
        broadRecoveryQueries.push('arsa payi karsiligi insaat');
        broadRecoveryQueries.push('eksik ifa');
    }
    const recoveryQueries = [
        ...broadRecoveryQueries,
        ...buildStatuteArticleAnchorQueries({
            rawText: contrastAwareRawText,
            querySeedText,
            packet,
            limit: 3,
        }),
        ...buildRelaxedLongformRecoveryQueries(recoverySeedTerms, { preserveEvidence: preserveEvidenceRetrieval }),
        ...(Array.isArray(queryProfile?.queryVariants) ? queryProfile.queryVariants.slice(0, 4) : []),
        ...getPacketSearchVariantQueries(packet, 2),
        ...buildPacketConceptQueries(packet, 4, { preserveEvidence: preserveEvidenceRetrieval }),
    ];

    if (
        isManualRecallEnabled()
        &&
        primaryDomain === 'ceza'
        && hasCezaDrugPossessionDefenseIntent({ querySeedText, rawText: contrastAwareRawText })
    ) {
        recoveryQueries.push(...buildCezaDefenseOutcomeVariants({ querySeedText, rawText: contrastAwareRawText }).slice(0, 4));
    }

    if (simpleTerms.length >= 4) {
        recoveryQueries.push(buildPlusJoinedPhraseVariant([
            simpleTerms[0],
            simpleTerms[1],
            simpleTerms[2],
            simpleTerms[3],
        ]));
    }

    if (simpleTerms.length >= 3) {
        recoveryQueries.push(buildPlusJoinedPhraseVariant([
            simpleTerms[0],
            simpleTerms[1],
            simpleTerms[2],
        ]));
    }

    if (isManualRecallEnabled() && primaryDomain === 'is_hukuku') {
        if (/(ise iade|gecersiz fesih|savunma alinmadan fesih|performans dusuklugu)/.test(normalizedRaw)) {
            recoveryQueries.push('"ise iade"+"gecersiz fesih"+"savunma alinmadan fesih"');
            recoveryQueries.push('"ise iade"+"performans dusuklugu"+"fesih"');
            recoveryQueries.push('"gecersiz fesih"+"is guvencesi"+"ise iade"');
            recoveryQueries.push('"performans dusuklugu gecerli fesih"');
        } else if (/(is kazasi|maluliyet|surekli is goremezlik)/.test(normalizedRaw)) {
            recoveryQueries.push('"is kazasi"+"surekli is goremezlik"+"maddi manevi tazminat"');
            recoveryQueries.push('"is kazasi"+"maluliyet"+"isverenin sorumlulugu"');
            recoveryQueries.push('"is guvenligi"+"is kazasi"+"tazminat"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'gayrimenkul') {
        if (/(ecrimisil|haksiz isgal|fuzuli isgal)/.test(normalizedRaw)) {
            recoveryQueries.push('"ecrimisil"+"haksiz isgal"+"fuzuli isgal"');
            recoveryQueries.push('"ecrimisil"+"tasinmaz"+"kullanim bedeli"');
            recoveryQueries.push('"haksiz isgal"+"ecrimisil"+"tapu"');
        }
        if (/(elatmanin onlenmesi|el atmanin onlenmesi|muhdesat|haksiz mudahale)/.test(normalizedRaw)) {
            recoveryQueries.push('"elatmanin onlenmesi"+"haksiz mudahale"+"tasinmaz"');
            recoveryQueries.push('"elatmanin onlenmesi"+"muhdesatin kal i"');
            recoveryQueries.push('"el atmanin onlenmesi"+"tapu"+"tescil"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'tuketici' && /(konut|gec teslim|teslim tarihi|cezai sart)/.test(normalizedRaw)) {
        recoveryQueries.push('"tuketici"+"konut gec teslim"+"cezai sart"');
        recoveryQueries.push('"on odemeli konut"+"gec teslim"+"bedel iadesi"');
        recoveryQueries.push('"konut satisi"+"gec teslim"+"tuketici"');
        recoveryQueries.push('"konut gec teslim"');
    }

    if (isManualRecallEnabled() && primaryDomain === 'anayasa') {
        if (/(ifade ozgurlugu|sosyal medya|elestiri|hakaret ayrimi)/.test(normalizedRaw)) {
            recoveryQueries.push('"anayasa mahkemesi"+"ifade ozgurlugu"+"bireysel basvuru"');
            recoveryQueries.push('"ifade ozgurlugu"+"sosyal medya"+"anayasa mahkemesi"');
            recoveryQueries.push('"ifade ozgurlugu"+"elestiri"+"hakaret ayrimi"');
        }
        if (/(makul sure|adil yargilanma|yargilamanin uzun surmesi)/.test(normalizedRaw)) {
            recoveryQueries.push('"anayasa mahkemesi"+"makul sure"+"bireysel basvuru"');
            recoveryQueries.push('"makul sure"+"adil yargilanma hakki"+"anayasa mahkemesi"');
            recoveryQueries.push('"yargilamanin uzun surmesi"+"makul sure"+"bireysel basvuru"');
        }
    }

    if (isManualRecallEnabled() && primaryDomain === 'miras' && /(reddi miras|mirasin reddi|tereke borc|murisin borc)/.test(normalizedRaw)) {
        recoveryQueries.push('"reddi miras"+"mirasin reddi"+"tereke borclari"');
        recoveryQueries.push('"mirasin reddi"+"murisin borclari"+"tereke"');
        recoveryQueries.push('"reddi miras"+"sulh hukuk mahkemesi"+"tereke"');
    }

    return filterQueriesForPrimaryDomain(filterOverBroadLongformQueries(
        filterContrastQueries(dedupeList(recoveryQueries.filter(Boolean))),
        { longTextSemanticMode: true }
    ), primaryDomain).slice(
        0,
        primaryDomain === 'anayasa' ? Math.min(4, SIMPLE_ZERO_RESULT_RECOVERY_QUERY_LIMIT) : SIMPLE_ZERO_RESULT_RECOVERY_QUERY_LIMIT
    );
};

const buildStructuredQueryVariant = (terms = []) => {
    const normalizedTerms = dedupeList(terms)
        .map((term) => normalizeText(term))
        .filter(Boolean)
        .slice(0, 3);

    if (normalizedTerms.length < 2) return '';

    const parts = normalizedTerms.map((term, index) => (
        term.includes(' ') || /\d/.test(term)
            ? (index === 0 ? `+"${term}"` : `"${term}"`)
            : (index === 0 ? `+${term}` : term)
    ));

    return dedupeList(parts).join(' ');
};

const buildDomainFocusedVariants = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    querySeedText = '',
    rawText = '',
    skillPlan = null,
} = {}) => {
    const fallbackSkillPackage = (skillPlan || areDomainSkillsDisabled())
        ? null
        : buildSkillBackedSearchPackage({
            rawText: [querySeedText, rawText].filter(Boolean).join(' ').trim(),
            preferredSource: 'all',
        });
    const resolvedSkillPlan = skillPlan || (
        fallbackSkillPackage?.primaryDomain === primaryDomain
            ? fallbackSkillPackage?.strategies?.[0]?.plan || null
            : null
    );
    const retrievalConcepts = dedupePhraseChunks(resolvedSkillPlan?.retrievalConcepts || [], 4);
    const supportConcepts = dedupePhraseChunks(resolvedSkillPlan?.supportConcepts || [], 4);
    const evidenceConcepts = dedupePhraseChunks(resolvedSkillPlan?.evidenceConcepts || [], 2);
    const skillClauses = dedupeList([
        ...(resolvedSkillPlan?.searchClauses || []),
        ...(resolvedSkillPlan?.candidateQueries || []),
    ]).slice(0, 4);
    const articleConcepts = dedupePhraseChunks([
        ...extractArticlePhraseChunks(querySeedText),
        ...extractArticlePhraseChunks(rawText),
    ], 2);

    if (retrievalConcepts.length === 0 && supportConcepts.length === 0 && evidenceConcepts.length === 0 && articleConcepts.length === 0 && skillClauses.length === 0) {
        return [];
    }

    const variants = [...skillClauses];
    const seedTerms = [
        ...retrievalConcepts,
        ...supportConcepts,
        ...evidenceConcepts,
        ...articleConcepts,
    ].slice(0, 6);

    if (seedTerms.length >= 2) variants.push(buildStructuredQueryVariant(seedTerms.slice(0, 2)));
    if (seedTerms.length >= 3) variants.push(buildStructuredQueryVariant(seedTerms.slice(0, 3)));
    if (seedTerms.length >= 4) variants.push(buildStructuredQueryVariant([seedTerms[0], seedTerms[2], seedTerms[3]]));

    return dedupeList(variants).slice(0, 4);
};

const extractDecisionSummary = (decision = {}) => {
    const candidate = [
        decision?.ozet,
        decision?.summary,
        decision?.summaryText,
        decision?.snippet,
        decision?.kararOzeti,
        decision?.kararOzet,
        decision?.highlightText,
        decision?.highlight,
        decision?.contentSummary,
    ].find((value) => String(value || '').trim());

    return String(candidate || '').replace(/\s+/g, ' ').trim();
};

const buildPreviewFromDocument = ({
    documentText = '',
} = {}) => {
    const compact = String(documentText || '').trim();
    if (!compact) return '';
    return compact.slice(0, 4500).trim();
};

const buildSelectionReason = ({
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    substantiveHits = [],
    evidenceHits = [],
    factPatternHits = [],
    proceduralHits = [],
} = {}) => {
    const required = dedupeList(substantiveHits).slice(0, 3);
    const evidence = dedupeList(evidenceHits).slice(0, 2);
    const facts = dedupeList(factPatternHits).slice(0, 3);
    const procedural = dedupeList(proceduralHits).slice(0, 2);

    if (required.length > 0) {
        const parts = [`Tam metin dogrulamasi: ${required.join(', ')} eslesmesi`];
        if (facts.length > 0) parts.push(`olay kalibi: ${facts.join(', ')}`);
        if (evidence.length > 0) parts.push(`delil sinyalleri: ${evidence.join(', ')}`);
        return parts.join(' | ');
    }

    if (procedural.length > 0) {
        return `${primaryDomain} alaninda usul baskinligi saptandi: ${procedural.join(', ')}`;
    }

    return `${primaryDomain} alaninda ilk adaylar arasinda anlam eslesmesi bulundu.`;
};

const assessSimpleQuality = ({
    results = [],
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    targetSources = [],
} = {}) => {
    const list = Array.isArray(results) ? results : [];
    const top = list[0] || null;
    const topThree = list.slice(0, 3);
    const reasons = [];
    let score = list.length > 0 ? 48 : 0;

    if (!top) {
        return {
            score: 0,
            reasons: ['no_candidates'],
        };
    }

    const expectedDanistay = ['idare', 'vergi'].includes(primaryDomain);
    if (expectedDanistay && top.source !== 'danistay') {
        score -= 24;
        reasons.push('wrong_source_bias');
    } else if (!expectedDanistay && top.source === 'danistay') {
        score -= 18;
        reasons.push('wrong_source_bias');
    } else {
        score += 8;
    }

    const topRequired = Array.isArray(top.matchedRequiredConcepts) ? top.matchedRequiredConcepts.length : 0;
    const topSubstantive = Array.isArray(top.contentMatchedSubstantive) ? top.contentMatchedSubstantive.length : 0;
    const topEvidence = Array.isArray(top.matchedEvidenceConcepts) ? top.matchedEvidenceConcepts.length : 0;
    const topNegative = Array.isArray(top.matchedNegativeConcepts) ? top.matchedNegativeConcepts.length : 0;
    const topProcedural = Array.isArray(top.contentProceduralHits) ? top.contentProceduralHits.length : 0;
    const topFactPatternAssessment = computeResultFactPatternAssessment(top);

    if (topRequired > 0 || topSubstantive > 0) {
        score += 20 + (topRequired * 4) + (topSubstantive * 3);
    } else {
        score -= 22;
        reasons.push('missing_substantive_match');
    }

    if (topFactPatternAssessment.hitCount > 0) {
        score += 14 + Math.min(16, topFactPatternAssessment.hitCount * 4);
    } else if (topProcedural > 0 || topRequired > 0 || topSubstantive > 0) {
        score -= 18;
        reasons.push('missing_fact_pattern');
    }

    if (topEvidence > 0) score += Math.min(10, topEvidence * 3);
    if (topNegative > 0) {
        score -= Math.min(18, topNegative * 6);
        reasons.push('negative_match_bias');
    }

    if (topProcedural > Math.max(1, topSubstantive)) {
        score -= 26;
        reasons.push('procedural_bias');
    }
    if (topFactPatternAssessment.proceduralShellBias) {
        score -= 24;
        reasons.push('procedural_shell_bias');
    }

    if (!String(top.ozet || top.snippet || '').trim()) {
        score -= 12;
        reasons.push('missing_preview');
    } else {
        score += 6;
    }

    if (!String(top.selectionReason || '').trim()) {
        score -= 8;
    } else {
        score += 4;
    }

    const topThreeSubstantive = topThree.reduce((total, item) => (
        total + (Array.isArray(item?.matchedRequiredConcepts) ? item.matchedRequiredConcepts.length : 0)
    ), 0);
    if (topThreeSubstantive >= 3) score += 12;

    if (Array.isArray(targetSources) && targetSources.length > 0) score += 2;

    return {
        score: Math.max(0, Math.min(100, score)),
        reasons: dedupeList(reasons),
        topFactPatternScore: topFactPatternAssessment.score,
        topFactPatternHitCount: topFactPatternAssessment.hitCount,
        topFactPatternHits: topFactPatternAssessment.hits,
        topProceduralHitCount: topFactPatternAssessment.proceduralHits.length,
        proceduralShellBias: topFactPatternAssessment.proceduralShellBias,
    };
};

const mapItemSource = (itemTypeName = '', fallbackSource = 'all') =>
    BEDDESTEN_ITEM_SOURCE_MAP[String(itemTypeName || '').trim()] || fallbackSource || 'all';

const formatDisplayDate = (decision = {}) => {
    const display = String(decision?.kararTarihiStr || '').trim();
    if (display) return display;

    const isoValue = String(decision?.kararTarihi || '').trim();
    if (!isoValue) return '';

    const parsed = new Date(isoValue);
    if (Number.isNaN(parsed.getTime())) return isoValue;

    return new Intl.DateTimeFormat('tr-TR').format(parsed);
};

const getBirimCodeMarkers = (code = '') => {
    const normalizedCode = normalizeBirimCode(code);
    const numberMatch = normalizedCode.match(/^([HCD])(\d{1,2})$/);
    if (numberMatch) {
        const value = Number(numberMatch[2]);
        if (numberMatch[1] === 'H') return [`${value}. hukuk dairesi`, `${value} hukuk dairesi`, `${value}. hukuk`, `${value} hukuk`];
        if (numberMatch[1] === 'C') return [`${value}. ceza dairesi`, `${value} ceza dairesi`, `${value}. ceza`, `${value} ceza`];
        if (numberMatch[1] === 'D') return [`${value}. daire`, `${value} daire`, `${value}. idari dava dairesi`, `${value} idari dava dairesi`];
    }

    if (normalizedCode === 'HGK') return ['hukuk genel kurulu'];
    if (normalizedCode === 'CGK') return ['ceza genel kurulu'];
    if (normalizedCode === 'VDDK') return ['vergi dava daireleri kurulu'];
    return [];
};

const getDomainDaireMarkers = (primaryDomain = DEFAULT_DOMAIN_PROFILE_ID) => {
    if (primaryDomain === 'ceza') return ['ceza dairesi', 'ceza genel kurulu'];
    if (primaryDomain === 'idare') return ['danistay', 'idari dava dairesi', ' daire'];
    if (primaryDomain === 'vergi') return ['vergi dava daireleri kurulu', ' daire'];
    if (primaryDomain === 'anayasa') return ['anayasa mahkemesi'];
    return ['hukuk dairesi', 'hukuk genel kurulu'];
};

const inferResultBirimFamily = (result = {}) => {
    const haystack = normalizeText([result?.daire, result?.title].filter(Boolean).join(' '));
    if (!haystack) return '';
    if (haystack.includes('ceza dairesi') || haystack.includes('ceza genel kurulu')) return 'C';
    if (haystack.includes('hukuk dairesi') || haystack.includes('hukuk genel kurulu')) return 'H';
    if (
        haystack.includes('danistay')
        || haystack.includes('idari dava dairesi')
        || haystack.includes('vergi dava daireleri kurulu')
    ) {
        return 'D';
    }
    return '';
};

const inferBirimCodeFromResult = (result = {}) =>
    dedupeBirimCodes([
        ...extractBirimCodesFromCourtHint(result?.daire || ''),
        ...extractBirimCodesFromCourtHint(result?.title || ''),
    ], 1)[0] || '';

const LEGACY_BIRIM_EQUIVALENT_RULES = [
    {
        primaryDomain: 'is_hukuku',
        target: 'H9',
        legacy: ['H22', 'H7'],
        subdomainPattern: /fazla|is_hukuku/,
    },
    {
        primaryDomain: 'borclar',
        target: 'H6',
        legacy: ['H15', 'H23'],
        subdomainPattern: /arsa_payi|kat_karsiligi|eser|insaat|yuklenici/,
    },
    {
        primaryDomain: 'aile',
        target: 'H2',
        legacy: ['H20', 'H5', 'H17'],
        subdomainPattern: /aile_6284|6284|uzaklastirma|zorlama/,
    },
];

const findLegacyEquivalentTargetBirimCode = ({
    result = {},
    targetBirimCodes = [],
    primaryDomain = '',
    subdomain = '',
} = {}) => {
    const inferredCode = inferBirimCodeFromResult(result);
    const targets = dedupeBirimCodes(targetBirimCodes, 8);
    if (!inferredCode || targets.length === 0) return '';

    const normalizedDomain = normalizeDomainId(primaryDomain || '', '');
    const normalizedSubdomain = normalizeText(subdomain || '');

    for (const rule of LEGACY_BIRIM_EQUIVALENT_RULES) {
        if (rule.primaryDomain && rule.primaryDomain !== normalizedDomain) continue;
        if (normalizedSubdomain && rule.subdomainPattern && !rule.subdomainPattern.test(normalizedSubdomain)) continue;
        if (!rule.legacy.includes(inferredCode)) continue;
        if (targets.includes(rule.target)) return rule.target;
    }

    return '';
};

const assessTargetBirimAlignment = ({
    result = {},
    targetBirimCodes = [],
    primaryDomain = '',
    subdomain = '',
} = {}) => {
    const normalizedTargetCodes = dedupeBirimCodes(Array.isArray(targetBirimCodes) ? targetBirimCodes : [], 8);
    if (normalizedTargetCodes.length === 0) {
        return {
            matched: false,
            matchRank: -1,
            sameFamilyMismatch: false,
            equivalentCode: '',
        };
    }

    const haystack = normalizeText([result?.daire, result?.title].filter(Boolean).join(' '));
    if (!haystack) {
        return {
            matched: false,
            matchRank: -1,
            sameFamilyMismatch: false,
            equivalentCode: '',
        };
    }

    let matchRank = -1;
    normalizedTargetCodes.forEach((code, codeIndex) => {
        const markers = getBirimCodeMarkers(code).map((item) => normalizeText(item));
        if (markers.some((marker) => marker && haystack.includes(marker))) {
            matchRank = matchRank === -1 ? codeIndex : Math.min(matchRank, codeIndex);
        }
    });

    if (matchRank >= 0) {
        return {
            matched: true,
            matchRank,
            sameFamilyMismatch: false,
            equivalentCode: normalizedTargetCodes[matchRank] || '',
        };
    }

    const equivalentCode = findLegacyEquivalentTargetBirimCode({
        result,
        targetBirimCodes: normalizedTargetCodes,
        primaryDomain,
        subdomain,
    });
    if (equivalentCode) {
        return {
            matched: true,
            matchRank: normalizedTargetCodes.indexOf(equivalentCode),
            sameFamilyMismatch: false,
            equivalentCode,
        };
    }

    const resultFamily = inferResultBirimFamily(result);
    const targetFamilies = new Set(
        normalizedTargetCodes
            .map((code) => normalizeBirimCode(code).charAt(0))
            .filter(Boolean)
    );

    return {
        matched: false,
        matchRank: -1,
        sameFamilyMismatch: Boolean(resultFamily) && targetFamilies.has(resultFamily),
        equivalentCode: '',
    };
};

const selectBirimCodeFromResults = ({
    results = [],
    targetBirimCodes = [],
    primaryTargetBirimCodes = [],
    fallbackToTarget = true,
    primaryDomain = '',
    subdomain = '',
} = {}) => {
    const targets = dedupeBirimCodes(targetBirimCodes, 8);
    const primaryTargets = dedupeBirimCodes(primaryTargetBirimCodes, 8);

    for (const result of Array.isArray(results) ? results : []) {
        for (const code of targets) {
            const alignment = assessTargetBirimAlignment({
                result,
                targetBirimCodes: [code],
                primaryDomain,
                subdomain,
            });
            if (alignment.matched) {
                return alignment.equivalentCode || code;
            }
        }
    }

    if (fallbackToTarget && primaryTargets.length > 0) return primaryTargets[0];

    for (const result of Array.isArray(results) ? results : []) {
        const inferred = inferBirimCodeFromResult(result);
        if (inferred) return inferred;
    }

    return fallbackToTarget ? (targets[0] || '') : '';
};

const buildAcceptedTopResultDaireler = ({
    results = [],
    targetBirimCodes = [],
    primaryDomain = '',
    subdomain = '',
} = {}) => {
    const accepted = [];

    for (const result of Array.isArray(results) ? results : []) {
        const equivalentCode = findLegacyEquivalentTargetBirimCode({
            result,
            targetBirimCodes,
            primaryDomain,
            subdomain,
        });
        if (equivalentCode) accepted.push(expandBirimAdiCode(equivalentCode));
        if (result?.daire) accepted.push(result.daire);
    }

    return dedupeList(accepted.filter(Boolean)).slice(0, 4);
};

const scoreResultForDomain = ({
    result = {},
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    subdomain = '',
    targetBirimCodes = [],
    routedCourtTypes = [],
    index = 0,
} = {}) => {
    const haystack = normalizeText([result?.daire, result?.title].filter(Boolean).join(' '));
    let score = 100 - index;

    targetBirimCodes.forEach((code, codeIndex) => {
        const markers = getBirimCodeMarkers(code).map((item) => normalizeText(item));
        if (markers.some((marker) => marker && haystack.includes(marker))) {
            score += 80 - (codeIndex * 10);
        }
    });
    const equivalentCode = findLegacyEquivalentTargetBirimCode({
        result,
        targetBirimCodes,
        primaryDomain,
        subdomain,
    });
    if (equivalentCode) {
        const equivalentIndex = Math.max(0, targetBirimCodes.indexOf(equivalentCode));
        score += 70 - (equivalentIndex * 10);
    }

    const domainMarkers = getDomainDaireMarkers(primaryDomain).map((item) => normalizeText(item));
    if (domainMarkers.some((marker) => marker && haystack.includes(marker))) {
        score += 20;
    }

    if (primaryDomain === 'ceza' && haystack.includes('hukuk dairesi')) score -= 40;
    if ((primaryDomain === 'idare' || primaryDomain === 'vergi') && result?.source !== 'danistay') score -= 50;
    if (
        routedCourtTypes.includes('YARGITAYKARARI')
        && result?.source === 'danistay'
        && !['idare', 'vergi'].includes(primaryDomain)
    ) {
        score -= 25;
    }

    return score;
};

const rerankResultsForDomain = ({
    results = [],
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    subdomain = '',
    targetBirimCodes = [],
    routedCourtTypes = [],
} = {}) =>
    (Array.isArray(results) ? results : [])
        .map((result, index) => ({
            ...result,
            __score: scoreResultForDomain({
                result,
                primaryDomain,
                subdomain,
                targetBirimCodes,
                routedCourtTypes,
                index,
            }),
            __index: index,
        }))
        .sort((left, right) => {
            if (right.__score !== left.__score) return right.__score - left.__score;
            return left.__index - right.__index;
        })
        .map(({ __score, __index, ...result }) => result);

const rerankResultsByDocumentContent = async ({
    results = [],
    primaryDomain = DEFAULT_DOMAIN_PROFILE_ID,
    querySeedText = '',
    rawText = '',
    queryMode = 'default',
    source = 'all',
    enabled = false,
    skillPlan = null,
    agentBundle = null,
    packet = null,
    userRole = '',
    abortSignal = null,
    provider = 'http',
} = {}) => {
    throwIfAbortRequested(abortSignal);
    const baseResults = Array.isArray(results) ? results : [];
    if (!enabled || baseResults.length === 0) {
        return {
            results: baseResults,
            diagnostics: {
                applied: false,
                rerankedCount: 0,
            },
        };
    }

    const signals = await buildDocumentRerankSignals({
        querySeedText,
        rawText,
        primaryDomain,
        packet,
        skillPlan,
        agentBundle,
        userRole,
    });
    const metadataCandidates = baseResults
        .slice(0, SIMPLE_METADATA_CANDIDATE_LIMIT)
        .map((result, index) => ({
            ...result,
            __baseIndex: index,
            __metadataScore: scoreMetadataCandidate({
                result,
                primaryDomain,
                signals,
            }).score,
        }))
        .filter((result) => String(result?.documentId || result?.documentUrl || '').trim());

    if (metadataCandidates.length === 0) {
        return {
            results: baseResults,
            diagnostics: {
                applied: false,
                rerankedCount: 0,
            },
        };
    }

    const docFetchCandidates = metadataCandidates
        .slice()
        .sort((left, right) => {
            if (right.__metadataScore !== left.__metadataScore) return right.__metadataScore - left.__metadataScore;
            return left.__baseIndex - right.__baseIndex;
        })
        .slice(0, SIMPLE_CONTENT_FETCH_LIMIT);
    const docFetchIndexSet = new Set(docFetchCandidates.map((result) => result.__baseIndex));

    const queryTextForEmbedding = String(
        skillPlan?.embeddingQuery
        || dedupeList([
            ...(skillPlan?.requiredConcepts || skillPlan?.mustConcepts || []),
        ]).join(' ')
        || querySeedText
        || rawText
        || ''
    ).trim();
    let queryEmbedding = null;
    if (isEmbeddingRerankEnabled() && queryTextForEmbedding) {
        try {
            queryEmbedding = await getEmbedding(queryTextForEmbedding, 'RETRIEVAL_QUERY');
        } catch {
            queryEmbedding = null;
        }
    }
    const embeddingCache = queryEmbedding ? new Map() : null;
    const docLimit = createAsyncLimit(SIMPLE_CONTENT_DOC_CONCURRENCY);

    const scoredEntries = await Promise.all(baseResults.map((result, index) => docLimit(async () => {
        throwIfAbortRequested(abortSignal);
        if (!docFetchIndexSet.has(index) || !String(result?.documentId || result?.documentUrl || '').trim()) {
            return {
                ...result,
                __docScore: 0,
                __docMergedScore: 0,
                __docEmbeddingScore: 0,
                __docProceduralShellBias: false,
                __docMetadataScore: index < SIMPLE_METADATA_CANDIDATE_LIMIT
                    ? Number(metadataCandidates.find((item) => item.__baseIndex === index)?.__metadataScore || 0)
                    : 0,
                __baseIndex: index,
            };
        }

        try {
            const documentPayload = await docFetchRequest(() => getLegalDocumentViaSimpleBedesten({
                source,
                documentId: result.documentId,
                documentUrl: result.documentUrl,
                abortSignal,
                provider,
                skipCliThrottle: true,
            }));
            const documentText = documentPayload?.document || '';
            const documentScore = scoreDocumentAgainstSignals({
                documentText,
                primaryDomain,
                signals,
            });
            const preview = buildPreviewFromDocument({
                documentText,
                phraseHits: documentScore.phraseHits,
                substantiveHits: documentScore.substantiveHits,
                evidenceHits: documentScore.evidenceHits,
            });
            const requiredConcepts = dedupeList([
                ...documentScore.mustHits,
                ...documentScore.substantiveHits,
                ...documentScore.phraseHits,
            ]).slice(0, 6);
            const supportConcepts = dedupeList(
                [
                    ...documentScore.phraseHits,
                    ...documentScore.factPatternHits,
                ].filter((item) => !requiredConcepts.includes(item))
            ).slice(0, 4);
            const factPatternAssessment = computeResultFactPatternAssessment({
                ...result,
                contentMatchedFactPattern: documentScore.factPatternHits,
                matchedRequiredConcepts: requiredConcepts,
                matchedSupportConcepts: supportConcepts,
                matchedEvidenceConcepts: documentScore.evidenceHits,
                contentProceduralHits: documentScore.proceduralHits,
            });
            let embeddingScore = 0;
            if (queryEmbedding) {
                try {
                    embeddingScore = await computeEmbeddingScore({
                        queryEmbedding,
                        documentText,
                        documentId: result.documentId || result.documentUrl || String(index),
                        cache: embeddingCache,
                    });
                } catch {
                    embeddingScore = 0;
                }
            }
            const mergedScore = mergeDocumentScores({
                lexicalScore: documentScore.score,
                embeddingScore,
                proceduralShellBias: factPatternAssessment.proceduralShellBias,
                queryMode,
            });
            const selectionReason = buildSelectionReason({
                primaryDomain,
                substantiveHits: documentScore.substantiveHits,
                evidenceHits: documentScore.evidenceHits,
                factPatternHits: documentScore.factPatternHits,
                proceduralHits: documentScore.proceduralHits,
            });

            return {
                ...result,
                __docScore: documentScore.score,
                __docMergedScore: mergedScore,
                __docEmbeddingScore: embeddingScore,
                __docMetadataScore: Number(metadataCandidates.find((item) => item.__baseIndex === index)?.__metadataScore || 0),
                __docPhraseHits: documentScore.phraseHits,
                __docQueryCoreHits: documentScore.queryCorePhraseHits,
                __docSubstantiveHits: documentScore.substantiveHits,
                __docEvidenceHits: documentScore.evidenceHits,
                __docFactPatternHits: documentScore.factPatternHits,
                __docTokenHits: documentScore.tokenHits,
                __docQueryTokenHits: documentScore.queryCoreTokenHits,
                __docMustHits: documentScore.mustHits,
                __docContrastHits: documentScore.contrastHits,
                __docNegativeHits: documentScore.negativeHits,
                __docProceduralHits: documentScore.proceduralHits,
                __docProceduralShellBias: factPatternAssessment.proceduralShellBias,
                __docPreview: preview,
                __docSelectionReason: selectionReason,
                __docRequiredConcepts: requiredConcepts,
                __docSupportConcepts: supportConcepts,
                __queryCoreSignalCount: Array.isArray(signals?.queryCorePhraseSignals) ? signals.queryCorePhraseSignals.length : 0,
                __queryTokenSignalCount: Array.isArray(signals?.queryCoreTokenSignals) ? signals.queryCoreTokenSignals.length : 0,
                __baseIndex: index,
            };
        } catch (error) {
            if (error?.code === 'REQUEST_ABORTED') throw error;
            return {
                ...result,
                __docScore: 0,
                __docMergedScore: 0,
                __docEmbeddingScore: 0,
                __docProceduralShellBias: false,
                __docMetadataScore: index < SIMPLE_METADATA_CANDIDATE_LIMIT
                    ? Number(metadataCandidates.find((item) => item.__baseIndex === index)?.__metadataScore || 0)
                    : 0,
                __baseIndex: index,
            };
        }
    })));

    const useJudge = String(process.env.LEGAL_AGENT_JUDGE || '1').trim() !== '0';
    let judgeDiagnostics = null;
    const judgeScoreMap = new Map();
    const judgeReasonMap = new Map();
    if (useJudge && agentBundle?.analysis) {
        const judgeCandidates = scoredEntries
            .filter((entry) => String(entry?.documentId || entry?.documentUrl || '').trim())
            .slice()
            .sort((left, right) => {
                if (right.__docMergedScore !== left.__docMergedScore) return right.__docMergedScore - left.__docMergedScore;
                return left.__baseIndex - right.__baseIndex;
            })
            .slice(0, 5)
            .map((entry) => ({
                documentId: entry.documentId || entry.documentUrl,
                title: entry.title || entry.kararAdi || '',
                daire: entry.daire || entry.mahkeme || '',
                summary: entry.ozet || entry.snippet || '',
                selectionReason: entry.__docSelectionReason || '',
            }));

        try {
            const judgeResult = await judgeDecisionSet({
                analysis: agentBundle.analysis,
                decisions: judgeCandidates,
            });
            (judgeResult?.rankedDecisions || []).forEach((item) => {
                judgeScoreMap.set(item.documentId, Number(item.score || 0));
                if (item.reason) judgeReasonMap.set(item.documentId, item.reason);
            });
            judgeDiagnostics = {
                applied: judgeScoreMap.size > 0,
                scoredCount: judgeScoreMap.size,
                rejectionReasons: judgeResult?.rejectionReasons || [],
            };
        } catch (error) {
            judgeDiagnostics = {
                applied: false,
                error: String(error?.code || error?.message || 'judge_failed'),
            };
        }
    }

    const reranked = scoredEntries
        .slice()
        .map((entry) => {
            const key = entry.documentId || entry.documentUrl || '';
            const judgeScore = judgeScoreMap.has(key) ? judgeScoreMap.get(key) : null;
            return {
                ...entry,
                __judgeScore: judgeScore,
                __judgeReason: judgeScore !== null ? judgeReasonMap.get(key) || '' : '',
            };
        })
        .sort((left, right) => {
            if (right.__judgeScore !== left.__judgeScore) {
                const leftScore = Number.isFinite(left.__judgeScore) ? left.__judgeScore : -1;
                const rightScore = Number.isFinite(right.__judgeScore) ? right.__judgeScore : -1;
                if (rightScore !== leftScore) return rightScore - leftScore;
            }
            if (right.__docMergedScore !== left.__docMergedScore) return right.__docMergedScore - left.__docMergedScore;
            if (right.__docScore !== left.__docScore) return right.__docScore - left.__docScore;
            return left.__baseIndex - right.__baseIndex;
        })
        .map(({
            __docScore,
            __docMergedScore,
            __docEmbeddingScore,
            __docMetadataScore,
            __docPhraseHits,
            __docQueryCoreHits,
            __docSubstantiveHits,
            __docEvidenceHits,
            __docFactPatternHits,
            __docTokenHits,
            __docQueryTokenHits,
            __docMustHits,
            __docContrastHits,
            __docNegativeHits,
            __docProceduralHits,
            __docProceduralShellBias,
            __docPreview,
            __docSelectionReason,
            __docRequiredConcepts,
            __docSupportConcepts,
            __queryCoreSignalCount,
            __queryTokenSignalCount,
            __judgeScore,
            __judgeReason,
            __sourceIndex,
            __baseIndex,
            ...result
        }) => ({
            ...result,
            judgeScore: Number.isFinite(__judgeScore) ? __judgeScore : undefined,
            judgeReason: __judgeReason ? __judgeReason : undefined,
            contentScore: __docScore || undefined,
            contentMergedScore: Number.isFinite(__docMergedScore) ? __docMergedScore : undefined,
            contentEmbeddingScore: __docEmbeddingScore || undefined,
            contentMetadataScore: Number.isFinite(__docMetadataScore) ? __docMetadataScore : undefined,
            contentMatchedPhrases: Array.isArray(__docPhraseHits) && __docPhraseHits.length > 0 ? __docPhraseHits : undefined,
            contentMatchedQueryCore: Array.isArray(__docQueryCoreHits) && __docQueryCoreHits.length > 0 ? __docQueryCoreHits : undefined,
            contentMatchedSubstantive: Array.isArray(__docSubstantiveHits) && __docSubstantiveHits.length > 0 ? __docSubstantiveHits : undefined,
            contentMatchedEvidence: Array.isArray(__docEvidenceHits) && __docEvidenceHits.length > 0 ? __docEvidenceHits : undefined,
            contentMatchedFactPattern: Array.isArray(__docFactPatternHits) && __docFactPatternHits.length > 0 ? __docFactPatternHits : undefined,
            contentMatchedTokens: Array.isArray(__docTokenHits) && __docTokenHits.length > 0 ? __docTokenHits : undefined,
            matchedMustConcepts: Array.isArray(__docMustHits) && __docMustHits.length > 0 ? __docMustHits : undefined,
            matchedContrastConcepts: Array.isArray(__docContrastHits) && __docContrastHits.length > 0 ? __docContrastHits : undefined,
            contentMatchedQueryTokens: Array.isArray(__docQueryTokenHits) && __docQueryTokenHits.length > 0 ? __docQueryTokenHits : undefined,
            contentProceduralHits: Array.isArray(__docProceduralHits) && __docProceduralHits.length > 0 ? __docProceduralHits : undefined,
            matchedRequiredConcepts: Array.isArray(__docRequiredConcepts) && __docRequiredConcepts.length > 0 ? __docRequiredConcepts : undefined,
            matchedSupportConcepts: Array.isArray(__docSupportConcepts) && __docSupportConcepts.length > 0 ? __docSupportConcepts : undefined,
            matchedEvidenceConcepts: Array.isArray(__docEvidenceHits) && __docEvidenceHits.length > 0 ? __docEvidenceHits : undefined,
            matchedNegativeConcepts: Array.isArray(__docNegativeHits) && __docNegativeHits.length > 0 ? __docNegativeHits : undefined,
            queryCoreSignalCount: Number(__queryCoreSignalCount || 0) || undefined,
            queryTokenSignalCount: Number(__queryTokenSignalCount || 0) || undefined,
            proceduralShellBias: __docProceduralShellBias || undefined,
            selectionReason: String(__docSelectionReason || result.selectionReason || '').trim() || undefined,
            retrievalStage: __docScore > 0 ? 'full_text' : (result.retrievalStage || 'summary'),
            summaryText: String(__docPreview || result.summaryText || result.ozet || result.snippet || '').trim() || undefined,
            ozet: String(__docPreview || result.ozet || result.snippet || '').trim(),
            snippet: String(__docPreview || result.snippet || result.ozet || '').trim(),
        }));

    return {
        results: reranked,
        diagnostics: {
            applied: true,
            rerankedCount: docFetchCandidates.length,
            metadataCandidateCount: metadataCandidates.length,
            docFetchCount: docFetchCandidates.length,
            embeddingApplied: Boolean(queryEmbedding),
            embeddingCandidateCount: queryEmbedding ? docFetchCandidates.length : 0,
            agentDiagnostics: signals?.agentDiagnostics || null,
            judgeDiagnostics,
        },
    };
};

const mapDecisionToResult = (decision = {}, source = 'all', index = 0) => {
    const daire = String(decision?.birimAdi || decision?.itemType?.description || '').trim();
    const esasNo = String(decision?.esasNo || '').trim();
    const kararNo = String(decision?.kararNo || '').trim();
    const documentId = String(decision?.documentId || '').trim();
    const directDocumentUrl = String(decision?.documentUrl || '').trim();
    const tarih = formatDisplayDate(decision);
    const sourceValue = mapItemSource(decision?.itemType?.name, source);
    const summary = extractDecisionSummary(decision) || String(decision?.ozet || decision?.snippet || '').trim();
    const title = [
        String(decision?.title || '').trim() || daire || decision?.itemType?.description || 'Karar',
        esasNo ? `${esasNo} E.` : '',
        kararNo ? `${kararNo} K.` : '',
    ].filter(Boolean).join(' ').trim();

    return {
        id: documentId || `simple-bedesten-${index + 1}`,
        documentId: documentId || undefined,
        documentUrl: directDocumentUrl || (documentId ? `https://mevzuat.adalet.gov.tr/ictihat/${documentId}` : undefined),
        sourceUrl: directDocumentUrl || (documentId ? `https://mevzuat.adalet.gov.tr/ictihat/${documentId}` : undefined),
        __sourceIndex: index,
        title: title || `Karar ${index + 1}`,
        daire,
        esasNo,
        kararNo,
        tarih,
        ozet: summary,
        snippet: summary,
        summaryText: summary || undefined,
        retrievalStage: summary ? 'summary' : undefined,
        source: sourceValue,
        sourceUsed: 'simple_bedesten',
    };
};

const formatDateBoundary = (value = '', boundary = 'start') => {
    const compact = String(value || '').trim();
    if (!compact) return undefined;
    if (compact.endsWith('Z') || compact.includes('T')) return compact;
    return boundary === 'start'
        ? `${compact}T00:00:00.000Z`
        : `${compact}T23:59:59.999Z`;
};

const buildSearchRequestBody = ({
    phrase,
    courtTypes,
    filters = {},
} = {}) => {
    const body = {
        data: {
            pageSize: Math.max(1, Number(filters?.pageSize || SIMPLE_DEFAULT_PAGE_SIZE)),
            pageNumber: Math.max(1, Number(filters?.page || filters?.pageNumber || 1)),
            itemTypeList: courtTypes,
            phrase,
            kararTarihiStart: formatDateBoundary(filters?.dateStart || filters?.kararTarihiStart, 'start'),
            kararTarihiEnd: formatDateBoundary(filters?.dateEnd || filters?.kararTarihiEnd, 'end'),
        },
        applicationName: 'UyapMevzuat',
        paging: true,
    };

    if (!body.data.kararTarihiStart) delete body.data.kararTarihiStart;
    if (!body.data.kararTarihiEnd) delete body.data.kararTarihiEnd;
    if (filters?.sortFields) body.data.sortFields = filters.sortFields;
    if (filters?.sortDirection) body.data.sortDirection = filters.sortDirection;
    if (filters?.birimAdi) {
        const mappedBirimAdi = expandBirimAdiCode(filters.birimAdi);
        if (mappedBirimAdi) body.data.birimAdi = mappedBirimAdi;
    }

    return body;
};

const runSearchAttempt = async ({
    phrase = '',
    courtTypes = [],
    filters = {},
    birimAdi = '',
    abortSignal = null,
    routingProfile = null,
} = {}) => {
    if (!phrase) return [];
    throwIfAbortRequested(abortSignal);

    if (courtTypes.includes('ANAYASA')) {
        return await searchAnayasaDecisions({
            routingProfile,
            abortSignal,
        });
    }

    const response = await postJsonWithTimeout(
        SEARCH_ENDPOINT,
        buildSearchRequestBody({
            phrase,
            courtTypes,
            filters: birimAdi ? { ...filters, birimAdi } : filters,
        }),
        abortSignal
    );

    return Array.isArray(response?.data?.emsalKararList)
        ? response.data.emsalKararList
        : [];
};

const mergeBedestenDecisionLists = (base = [], additions = []) => {
    const merged = [];
    const seen = new Set();

    for (const item of [...(Array.isArray(base) ? base : []), ...(Array.isArray(additions) ? additions : [])]) {
        const identity = String(
            item?.documentId
            || `${item?.birimAdi || ''}|${item?.esasNo || ''}|${item?.kararNo || ''}|${item?.kararTarihiStr || item?.kararTarihi || ''}`
        ).trim();

        if (!identity || seen.has(identity)) continue;
        seen.add(identity);
        merged.push(item);
    }

    return merged;
};

const decodeHtmlEntities = (html = '') =>
    String(html || '')
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, '\'')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>');

const stripHtml = (value = '') =>
    decodeHtmlEntities(String(value || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

const convertHtmlToSimpleMarkdown = (html = '') => {
    if (!html) return '';

    const withHeadings = String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\s*li[^>]*>/gi, '\n- ')
        .replace(/<\s*\/li\s*>/gi, '')
        .replace(/<\s*(p|div|section|article|tr|table|ul|ol|blockquote)[^>]*>/gi, '\n')
        .replace(/<\s*\/(p|div|section|article|tr|table|ul|ol|blockquote)\s*>/gi, '\n')
        .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_match, level, content) => {
            const clean = stripHtml(content);
            return clean ? `\n\n${'#'.repeat(Number(level))} ${clean}\n\n` : '\n';
        })
        .replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_match, _tag, content) => {
            const clean = stripHtml(content);
            return clean ? `**${clean}**` : '';
        })
        .replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_match, _tag, content) => {
            const clean = stripHtml(content);
            return clean ? `*${clean}*` : '';
        })
        .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_match, href, content) => {
            const clean = stripHtml(content);
            return clean ? `[${clean}](${href})` : href;
        });

    return decodeHtmlEntities(withHeadings)
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\n\s*-\s+/g, '\n- ')
        .trim();
};

export const supportsSimpleBedestenSearch = ({ source = 'all', filters = {} } = {}) =>
    resolveCourtTypes({ source, filters }).supported;

export const searchLegalDecisionsViaSimpleBedesten = async ({
    source = 'all',
    keyword = '',
    rawQuery = '',
    filters = {},
    searchMode = 'auto',
    legalSearchPacket = null,
    hybridFastMode = false,
    abortSignal = null,
    provider = 'http',
    userRole = '',
} = {}) => {
    throwIfAbortRequested(abortSignal);
    void provider;
    const rateLimitedAttemptCountAtStart = bedestenRateLimitAttemptCount;
    const resolvedContract = resolveLegalSearchContract({
        rawText: rawQuery || keyword,
        preferredSource: source,
        explicitPacket: legalSearchPacket,
    });
    const seedResolvedContract = !legalSearchPacket && String(keyword || '').trim()
        ? resolveLegalSearchContract({
            rawText: keyword,
            preferredSource: source,
            explicitPacket: null,
        })
        : null;
    let normalizedPacket = normalizeLegalSearchPacket(
        (!legalSearchPacket && seedResolvedContract?.legalSearchPacket)
            ? seedResolvedContract.legalSearchPacket
            : resolvedContract.legalSearchPacket
    );
    const routingProfile = normalizeRoutingProfile(
        (!legalSearchPacket && seedResolvedContract?.routingProfile)
            ? seedResolvedContract.routingProfile
            : resolvedContract.routingProfile
    );
    const explicitRoutingIntent = hasExplicitRoutingIntent({
        source,
        filters,
        rawQuery,
        keyword,
    });
    const packetDrivenRouting = resolvePacketDrivenRouting({
        source,
        filters,
        packet: explicitRoutingIntent ? normalizedPacket : null,
    });
    const baseRouting = resolveCourtTypes({
        source: packetDrivenRouting.source,
        filters: packetDrivenRouting.filters,
    });
    const sanitizedKeyword = sanitizeLegalInput(keyword);
    const sanitizedRawQuery = sanitizeLegalInput(rawQuery || keyword);
    const originalLegalText = [String(keyword || '').trim(), String(rawQuery || '').trim()]
        .filter(Boolean)
        .join(' ')
        .trim();
    const initialQuerySeedText =
        String(keyword || '').trim()
        || String(sanitizedKeyword.text || '').trim()
        || compactSimpleLegalQuery(originalLegalText)
        || compactSimpleLegalQuery(sanitizedRawQuery.text)
        || buildPacketDrivenQuerySeedText(
            normalizedPacket,
            sanitizedKeyword.text || sanitizedRawQuery.text
        );
    const initialDomainText = dedupeList([
        sanitizedKeyword.text,
        sanitizedRawQuery.text,
        ...(normalizedPacket?.requiredConcepts || []),
        ...(normalizedPacket?.supportConcepts || []),
        ...(normalizedPacket?.evidenceConcepts || []),
        ...(normalizedPacket?.negativeConcepts || []),
    ].filter(Boolean)).join(' ').trim();
    const initialInferredPrimaryDomain = inferPrimaryDomain({
        effectiveText: initialQuerySeedText || initialDomainText,
        source: packetDrivenRouting.source,
        filters: packetDrivenRouting.filters,
    });
    const rawDomainOverride = inferPrimaryDomain({
        effectiveText: originalLegalText || sanitizedRawQuery.text || sanitizedKeyword.text,
        source: 'all',
        filters: { searchArea: 'auto' },
    });
    const packetPrimaryDomain = normalizeDomainId(normalizedPacket?.primaryDomain || '', '');
    const effectiveDomainOverride = packetPrimaryDomain || rawDomainOverride;
    const domainLocked = false;
    const querySeedText = initialQuerySeedText;
    const domainText = initialDomainText;
    const inferredPrimaryDomain = initialInferredPrimaryDomain;
    const domainSkillsDisabled = areDomainSkillsDisabled();
    const seedDrivenSkillPackage = domainSkillsDisabled
        ? null
        : buildSkillBackedSearchPackage({
            rawText: querySeedText || domainText,
            preferredSource: packetDrivenRouting.source,
        });
    const resolvedSkillPackage = domainSkillsDisabled ? null : resolvedContract.skillPackage;
    const expectedPrimaryDomain = normalizeDomainId(
        packetPrimaryDomain || rawDomainOverride || routingProfile?.primaryDomain || inferredPrimaryDomain,
        DEFAULT_DOMAIN_PROFILE_ID
    );
    const runtimeSkillPackage = domainSkillsDisabled
        ? null
        : (
            resolvedSkillPackage
            && normalizeDomainId(resolvedSkillPackage?.primaryDomain || '', DEFAULT_DOMAIN_PROFILE_ID) === expectedPrimaryDomain
                ? resolvedSkillPackage
                : (seedDrivenSkillPackage || resolvedSkillPackage)
        );
    const runtimeSkillPlan = Array.isArray(runtimeSkillPackage?.strategies)
        ? runtimeSkillPackage.strategies[0]?.plan || null
        : null;
    const baseSkillPlan = buildPacketBackedSkillPlan(
        normalizedPacket,
        runtimeSkillPlan
    );
    const naturalLongformMode =
        String(process.env.LEGAL_SIMPLE_NATURAL_LONGFORM_MODE || '0').trim().toLowerCase() === 'true'
        && (
            String(normalizedPacket?.queryMode || '').trim().toLowerCase() === 'long_fact'
            || String(normalizedPacket?.queryMode || '').trim().toLowerCase() === 'case_file'
            || sanitizedRawQuery.text.length >= 180
        );
    const primaryDomain = normalizeDomainId(
        packetPrimaryDomain
        || rawDomainOverride
        || routingProfile?.primaryDomain
        || inferredPrimaryDomain
        || runtimeSkillPackage?.primaryDomain,
        DEFAULT_DOMAIN_PROFILE_ID
    );
    const officialStrategy = buildOfficialSearchStrategy(normalizedPacket, {
        source: packetDrivenRouting.source,
        rawText: sanitizedRawQuery.text || sanitizedKeyword.text,
        querySeedText,
    });
    const useAgentPipeline =
        !hybridFastMode
        && String(process.env.LEGAL_AGENT_PIPELINE || '1').trim() !== '0';
    let agentBundle = null;
    if (useAgentPipeline && (sanitizedRawQuery.text || sanitizedKeyword.text)) {
        try {
            agentBundle = await buildAgentSignalBundle({
                rawText: [
                    querySeedText,
                    initialQuerySeedText,
                    sanitizedRawQuery.text,
                    sanitizedKeyword.text,
                ].filter(Boolean).join(' ').trim(),
            });
        } catch {
            agentBundle = null;
        }
    }
    const agenticSignalsEnabled =
        !hybridFastMode
        && String(process.env.LEGAL_AGENTIC_SIGNALS_ENABLED || '').trim() === 'true';
    const agentSignalPlan = agenticSignalsEnabled
        ? await generateAgenticDomainSignals({
            rawText: sanitizedRawQuery.text || sanitizedKeyword.text,
            querySeedText: querySeedText || initialQuerySeedText || sanitizedRawQuery.text || sanitizedKeyword.text,
            primaryDomain,
            packet: normalizedPacket,
            skillPlan: baseSkillPlan,
        })
        : null;
    let skillPlan = buildAgenticAugmentedSkillPlan(baseSkillPlan, agentSignalPlan);
    const geminiExpandedVariants = hybridFastMode
        ? []
        : await expandQueryWithGemini({
            rawQuery: querySeedText || domainText || sanitizedRawQuery.text || sanitizedKeyword.text,
            caseType: normalizedPacket?.caseType || routingProfile?.subdomain || '',
            primaryDomain,
            existingVariants: dedupeList([
                ...(officialStrategy.queryClauses || []),
                ...(normalizedPacket?.searchVariants || []).map((item) => item?.query),
                normalizedPacket?.searchSeedText,
                normalizedPacket?.caseType,
                ...(normalizedPacket?.requiredConcepts || []),
                ...(normalizedPacket?.supportConcepts || []),
                ...(agentSignalPlan?.mustConcepts || agentSignalPlan?.retrievalConcepts || []),
                ...(agentSignalPlan?.candidateQueries || []),
                ...(agentSignalPlan?.searchClauses || []),
            ]),
            agenticSignals: agentSignalPlan,
        });
    if (geminiExpandedVariants.length > 0) {
        normalizedPacket = {
            ...(normalizedPacket || {}),
            searchVariants: mergePacketSearchVariants({
                baseVariants: normalizedPacket?.searchVariants || [],
                additions: geminiExpandedVariants.map((query) => ({
                    query,
                    mode: 'gemini_dynamic',
                })),
            }),
        };
    }
    let routing = resolveRoutedCourtTypes({
        baseRouting,
        primaryDomain,
        source: packetDrivenRouting.source,
        filters: packetDrivenRouting.filters,
    });
    if (!explicitRoutingIntent && normalizeSource(source) === 'all' && primaryDomain === DEFAULT_DOMAIN_PROFILE_ID) {
        routing = baseRouting;
    }

    const primaryQuery = compactSimpleLegalQuery(querySeedText);
    const exactKeywordVariant = buildExactKeywordVariant(keyword);
    const packetRequiredVariant = buildStructuredQueryVariant(normalizedPacket?.requiredConcepts || []);
    const packetSupportVariant = buildStructuredQueryVariant(dedupeList([
        ...(normalizedPacket?.requiredConcepts || []).slice(0, 2),
        ...(normalizedPacket?.supportConcepts || []).slice(0, 2),
    ]));
    const exactPhraseVariant = buildQuotedRequiredPhraseVariant(querySeedText);
    const simpleLongformVariants = buildSimpleLongformVariants({
        primaryDomain,
        rawText: rawQuery || domainText,
        querySeedText,
        packet: normalizedPacket,
    });
    const retrievalInitialKeyword =
        exactKeywordVariant
        || simpleLongformVariants[0]
        || packetRequiredVariant
        || exactPhraseVariant
        || primaryQuery
        || '';
    const semanticEmbeddingQuery = buildSemanticEmbeddingQuery({
        primaryDomain,
        rawText: rawQuery || domainText || sanitizedRawQuery.text,
        querySeedText,
        packet: normalizedPacket,
        skillPlan,
    });
    skillPlan = {
        ...(skillPlan || {}),
        initialKeyword: retrievalInitialKeyword || skillPlan?.initialKeyword,
        embeddingQuery: semanticEmbeddingQuery || skillPlan?.embeddingQuery || retrievalInitialKeyword,
    };
    const focusedVariants = buildDomainFocusedVariants({
        primaryDomain,
        querySeedText,
        rawText: domainText,
        skillPlan,
    });
    const cezaFocusedVariants = primaryDomain === 'ceza'
        ? buildCezaFocusedVariants({
            querySeedText,
            rawText: rawQuery || domainText,
        })
        : [];
    const cezaVariantContext = {
        querySeedText,
        rawText: rawQuery || domainText,
    };
    const agentQueryVariants = dedupeList([
        ...(agentSignalPlan?.candidateQueries || []),
        ...(agentSignalPlan?.searchClauses || []),
    ])
        .map((query) => String(query || '').trim())
        .filter((query) => query.length > 2 && query.length <= 160 && !query.includes('\n'))
        .slice(0, 5);
    const strictOfficialQueryVariants = officialStrategy.strictVerificationRequired
        ? dedupeList([
            ...(officialStrategy.queryClauses || []),
            exactKeywordVariant,
            primaryQuery,
        ].filter(Boolean)).slice(0, SIMPLE_EXPANDED_PACKET_VARIANT_LIMIT)
        : [];
    const lockedQueryVariantSet = filterVariantsForLockedDomain({
        primaryDomain,
        variants: [
            ...(officialStrategy.queryClauses || []),
            exactKeywordVariant,
            ...simpleLongformVariants,
            packetRequiredVariant,
            packetSupportVariant,
            exactPhraseVariant,
            ...agentQueryVariants,
            ...focusedVariants,
            ...geminiExpandedVariants,
            primaryQuery,
        ],
        fallbackVariants: [
            ...(officialStrategy.queryClauses || []),
            exactKeywordVariant,
            ...simpleLongformVariants,
            packetRequiredVariant,
            exactPhraseVariant,
            primaryQuery,
        ],
    });
    const domainSafeQueryVariants = lockedQueryVariantSet.variants;
    const queryVariants = officialStrategy.strictVerificationRequired
        ? strictOfficialQueryVariants
        : (primaryDomain === 'ceza'
        ? filterConflictingCezaVariants({
            variants: [
                ...(officialStrategy.queryClauses || []),
                exactKeywordVariant,
                ...cezaFocusedVariants,
                ...simpleLongformVariants,
                packetRequiredVariant,
                packetSupportVariant,
                exactPhraseVariant,
                ...agentQueryVariants,
                ...focusedVariants,
                ...geminiExpandedVariants,
                primaryQuery,
            ],
            ...cezaVariantContext,
        })
        : isLockedDomain(primaryDomain)
            ? domainSafeQueryVariants
        : dedupeList([
            ...(officialStrategy.queryClauses || []),
            exactKeywordVariant,
            ...simpleLongformVariants,
            packetRequiredVariant,
            packetSupportVariant,
            exactPhraseVariant,
            ...agentQueryVariants,
            ...cezaFocusedVariants,
            ...focusedVariants,
            ...geminiExpandedVariants,
            primaryQuery,
        ].filter(Boolean))).slice(0, SIMPLE_EXPANDED_PACKET_VARIANT_LIMIT);
    const phaseOneQueries = officialStrategy.strictVerificationRequired
        ? strictOfficialQueryVariants.slice(0, 4)
        : (primaryDomain === 'ceza'
        ? filterConflictingCezaVariants({
            variants: [
                ...(officialStrategy.queryClauses || []).slice(0, 2),
                exactKeywordVariant,
                ...cezaFocusedVariants.slice(0, 3),
                ...simpleLongformVariants.slice(0, 2),
                packetRequiredVariant,
                exactPhraseVariant,
                ...agentQueryVariants.slice(0, 2),
                ...focusedVariants.slice(0, 2),
                ...geminiExpandedVariants.slice(0, 2),
            ],
            ...cezaVariantContext,
        })
        : isLockedDomain(primaryDomain)
            ? domainSafeQueryVariants.slice(0, 4)
        : dedupeList([
            ...(officialStrategy.queryClauses || []).slice(0, 2),
            exactKeywordVariant,
            ...simpleLongformVariants.slice(0, 2),
            packetRequiredVariant,
            exactPhraseVariant,
            ...agentQueryVariants.slice(0, 2),
            ...cezaFocusedVariants.slice(0, 2),
            ...focusedVariants.slice(0, 2),
            ...geminiExpandedVariants.slice(0, 2),
        ].filter(Boolean))).slice(0, 4);
    const phaseTwoQueries = officialStrategy.strictVerificationRequired
        ? strictOfficialQueryVariants.slice(4, 9)
        : (primaryDomain === 'ceza'
        ? filterConflictingCezaVariants({
            variants: [
                ...(officialStrategy.queryClauses || []).slice(2),
                ...cezaFocusedVariants.slice(3),
                ...simpleLongformVariants.slice(2),
                packetSupportVariant,
                ...agentQueryVariants.slice(2),
                ...focusedVariants.slice(2),
                ...geminiExpandedVariants.slice(2, 5),
                primaryQuery,
            ],
            ...cezaVariantContext,
        })
        : isLockedDomain(primaryDomain)
            ? domainSafeQueryVariants.slice(4, 8)
        : dedupeList([
            ...(officialStrategy.queryClauses || []).slice(2),
            ...simpleLongformVariants.slice(2),
            packetSupportVariant,
            ...agentQueryVariants.slice(2),
            ...cezaFocusedVariants.slice(2),
            ...focusedVariants.slice(2),
            ...geminiExpandedVariants.slice(2, 5),
            primaryQuery,
        ].filter(Boolean))).slice(0, 5);
    const extraVariantEnabled =
        String(searchMode || '').trim().toLowerCase() === 'pro';
    const metadataPrimaryBirimCodes = dedupeBirimCodes([
        ...(normalizedPacket?.primaryBirimCodes || []),
        ...(routingProfile?.primaryBirimCodes || []),
        ...(skillPlan?.primaryBirimCodes || []),
    ], 6);
    const metadataSecondaryBirimCodes = dedupeBirimCodes([
        ...(normalizedPacket?.secondaryBirimCodes || []),
        ...(routingProfile?.secondaryBirimCodes || []),
        ...(skillPlan?.secondaryBirimCodes || []),
    ], 8);
    const primaryTargetBirimCodes = metadataPrimaryBirimCodes;
    const secondaryTargetBirimCodes = metadataSecondaryBirimCodes;
    const explicitBirimIntent = false;
    const routingMode = 'semantic_content';
    const effectiveRoutingMode = explicitBirimIntent ? routingMode : 'source_first';
    const isSourceFirstRouting = effectiveRoutingMode === 'source_first';
    const allowSecondaryRouting = effectiveRoutingMode === 'primary_secondary' && secondaryTargetBirimCodes.length > 0;
    const targetBirimCodes = explicitBirimIntent
        ? dedupeBirimCodes([
            ...primaryTargetBirimCodes,
            ...secondaryTargetBirimCodes,
        ], SIMPLE_MAX_TARGET_BIRIM_CODES)
        : dedupeBirimCodes([
            ...metadataPrimaryBirimCodes,
            ...metadataSecondaryBirimCodes,
        ], SIMPLE_MAX_TARGET_BIRIM_CODES);
    const rankingTargetBirimCodes = explicitBirimIntent
        ? (primaryTargetBirimCodes.length > 0 ? primaryTargetBirimCodes : targetBirimCodes)
        : (metadataPrimaryBirimCodes.length > 0
            ? dedupeBirimCodes([...metadataPrimaryBirimCodes, ...metadataSecondaryBirimCodes], SIMPLE_MAX_TARGET_BIRIM_CODES)
            : targetBirimCodes);
    const attemptFilters = extraVariantEnabled
        ? {
            ...packetDrivenRouting.filters,
            dateStart: officialStrategy.dateFrom || packetDrivenRouting.filters?.dateStart,
            dateEnd: officialStrategy.dateTo || packetDrivenRouting.filters?.dateEnd,
            birimAdi: packetDrivenRouting.filters?.birimAdi,
            pageSize: Math.max(
                Number(packetDrivenRouting.filters?.pageSize || 0) || 0,
                SIMPLE_PRO_PAGE_SIZE
            ),
        }
        : {
            ...packetDrivenRouting.filters,
            dateStart: officialStrategy.dateFrom || packetDrivenRouting.filters?.dateStart,
            dateEnd: officialStrategy.dateTo || packetDrivenRouting.filters?.dateEnd,
            birimAdi: packetDrivenRouting.filters?.birimAdi,
        };

    if (!routing.supported) {
        return {
            supported: false,
            results: [],
            source: normalizeSource(source),
            legalSearchPacket: normalizedPacket || null,
            aiSearchPlan: resolvedContract.aiSearchPlan || null,
            resolvedContract: {
                legalSearchPacket: normalizedPacket || null,
                aiSearchPlan: resolvedContract.aiSearchPlan || null,
            },
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                queryVariants,
                fallbackUsed: false,
                fallbackReason: routing.reason || 'unsupported_route',
                upstream: 'bedesten',
                zeroResultReason: null,
                targetSources: routing.courtTypes,
                primaryDomain,
                agentDomain: agentSignalPlan?.primaryDomain || primaryDomain,
                initialKeyword: String(skillPlan?.initialKeyword || '').trim() || null,
                embeddingQuery: String(skillPlan?.embeddingQuery || agentSignalPlan?.embeddingQuery || '').trim() || null,
                packetApplied: Boolean(normalizedPacket),
                packetPrimaryDomain: normalizedPacket?.primaryDomain || null,
                packetCaseType: normalizedPacket?.caseType || null,
                packetRequiredConceptCount: Array.isArray(normalizedPacket?.requiredConcepts) ? normalizedPacket.requiredConcepts.length : 0,
                agenticSignalMode: agentSignalPlan?.diagnostics?.mode || null,
                agenticSignalsApplied: Boolean(agentSignalPlan),
                rawDomainOverride: rawDomainOverride || null,
                domainLocked,
                domainSkillsDisabled,
                domainSafeVariantCount: domainSafeQueryVariants.length,
                rejectedCrossDomainVariantCount: Number(lockedQueryVariantSet?.rejectedCount || 0),
                birimAdiCandidates: targetBirimCodes,
                finalMatchedCount: 0,
                familyRejectCount: 0,
            },
        };
    }

    let decisionList = [];
    let selectedQueryVariant = null;
    let selectedQueryVariantMeta = null;
    const searchVariantAttempts = [];
    const unifiedRetrievalQueries = buildUnifiedRetrievalQueries({
        primaryDomain,
        rawText: domainText,
        querySeedText,
        packet: normalizedPacket,
        phaseOneQueries,
        phaseTwoQueries,
        queryVariants,
        userRole,
    });
    console.info(
        `[LEGAL_SEARCH] Bedesten extracted queries domain=${primaryDomain} count=${unifiedRetrievalQueries.length} first=${JSON.stringify(unifiedRetrievalQueries.slice(0, 3))}`
    );
    const zeroResultRecoveryQueries = buildZeroResultRecoveryQueries({
        primaryDomain,
        rawText: domainText,
        querySeedText,
        packet: normalizedPacket,
        userRole,
    });
    const phaseAttemptSummary = {
        unified_retrieval: {
            queryCount: unifiedRetrievalQueries.length,
            birimCount: 1,
        },
        zero_result_recovery: {
            queryCount: zeroResultRecoveryQueries.length,
        },
        target_family_recovery: {
            queryCount: 0,
        },
    };
    const retrievalAttemptErrors = [];
    let rateLimitedDuringRetrieval = false;

    const retrievalLongTextMode = ['long_fact', 'case_file', 'document_style'].includes(
        String(normalizedPacket?.queryMode || '').trim().toLowerCase()
    ) || String(domainText || rawQuery || '').length >= 700;
    const minimumUnifiedRetrievalAttempts = retrievalLongTextMode
        ? Math.min(3, unifiedRetrievalQueries.length)
        : 1;

    for (const [queryIndex, queryVariant] of unifiedRetrievalQueries.entries()) {
        throwIfAbortRequested(abortSignal);
        let attemptResults = [];
        try {
            attemptResults = await runSearchAttempt({
                phrase: queryVariant,
                courtTypes: routing.courtTypes,
                filters: attemptFilters,
                birimAdi: '',
                abortSignal,
                routingProfile,
            });
        } catch (error) {
            retrievalAttemptErrors.push({
                query: queryVariant,
                error: String(error?.code || error?.message || 'search_attempt_failed'),
            });
            phaseAttemptSummary.unified_retrieval[queryVariant] = 0;
            if (isBedestenRateLimitError(error)) {
                rateLimitedDuringRetrieval = true;
                break;
            }
            continue;
        }

        phaseAttemptSummary.unified_retrieval[queryVariant] = attemptResults.length;
        const attemptSummary = {
            query: queryVariant,
            resultCount: attemptResults.length,
            order: queryIndex,
            phase: 'unified_retrieval',
            ...scoreQueryVariantCoreCoverage({
                query: queryVariant,
                packet: normalizedPacket,
                skillPlan,
            }),
        };
        attemptSummary.coreCoverageScore = attemptSummary.score;
        delete attemptSummary.score;
        searchVariantAttempts.push(attemptSummary);

        if (attemptResults.length > 0) {
            selectedQueryVariantMeta = selectBestSuccessfulQueryVariant({
                current: selectedQueryVariantMeta,
                candidate: attemptSummary,
                packet: normalizedPacket,
                skillPlan,
            });
            selectedQueryVariant = selectedQueryVariantMeta?.query || queryVariant;
        }

        if (attemptResults.length > 0) {
            decisionList = mergeBedestenDecisionLists(decisionList, attemptResults);
        }

        decisionList = dedupeResultsByIdentity(decisionList).slice(0, SIMPLE_MAX_CANDIDATE_LIMIT);
        const completedMinimumAttempts = (queryIndex + 1) >= minimumUnifiedRetrievalAttempts;
        if (primaryDomain === 'anayasa' && decisionList.length >= 1 && completedMinimumAttempts) break;
        if (decisionList.length >= 15 && completedMinimumAttempts) break;
    }

    if (decisionList.length === 0 && extraVariantEnabled && !rateLimitedDuringRetrieval) {
        const requiredVariant = buildRequiredTermVariant(primaryQuery);
        if (requiredVariant && !unifiedRetrievalQueries.includes(requiredVariant)) {
            try {
                const fallbackResults = await runSearchAttempt({
                    phrase: requiredVariant,
                    courtTypes: routing.courtTypes,
                    filters: attemptFilters,
                    birimAdi: '',
                    abortSignal,
                    routingProfile,
                });
                phaseAttemptSummary.unified_retrieval[requiredVariant] = fallbackResults.length;
                if (fallbackResults.length > 0) {
                    const fallbackAttemptSummary = {
                        query: requiredVariant,
                        resultCount: fallbackResults.length,
                        order: unifiedRetrievalQueries.length,
                        phase: 'required_variant',
                        ...scoreQueryVariantCoreCoverage({
                            query: requiredVariant,
                            packet: normalizedPacket,
                            skillPlan,
                        }),
                    };
                    fallbackAttemptSummary.coreCoverageScore = fallbackAttemptSummary.score;
                    delete fallbackAttemptSummary.score;
                    searchVariantAttempts.push(fallbackAttemptSummary);
                    selectedQueryVariantMeta = selectBestSuccessfulQueryVariant({
                        current: selectedQueryVariantMeta,
                        candidate: fallbackAttemptSummary,
                        packet: normalizedPacket,
                        skillPlan,
                    });
                    selectedQueryVariant = selectedQueryVariantMeta?.query || requiredVariant;
                    decisionList = mergeBedestenDecisionLists(decisionList, fallbackResults);
                    decisionList = dedupeResultsByIdentity(decisionList).slice(0, SIMPLE_MAX_CANDIDATE_LIMIT);
                }
            } catch (error) {
                retrievalAttemptErrors.push({
                    query: requiredVariant,
                    error: String(error?.code || error?.message || 'search_attempt_failed'),
                });
                phaseAttemptSummary.unified_retrieval[requiredVariant] = 0;
                if (isBedestenRateLimitError(error)) {
                    rateLimitedDuringRetrieval = true;
                }
            }
        }
    }

    if (decisionList.length === 0 && zeroResultRecoveryQueries.length > 0 && !rateLimitedDuringRetrieval) {
        for (const recoveryQuery of zeroResultRecoveryQueries) {
            throwIfAbortRequested(abortSignal);
            try {
                const recoveryResults = await runSearchAttempt({
                    phrase: recoveryQuery,
                    courtTypes: routing.courtTypes,
                    filters: attemptFilters,
                    birimAdi: '',
                    abortSignal,
                    routingProfile,
                });
                phaseAttemptSummary.zero_result_recovery[recoveryQuery] = recoveryResults.length;
                if (recoveryResults.length > 0) {
                    const recoveryAttemptSummary = {
                        query: recoveryQuery,
                        resultCount: recoveryResults.length,
                        order: unifiedRetrievalQueries.length + searchVariantAttempts.length,
                        phase: 'zero_result_recovery',
                        ...scoreQueryVariantCoreCoverage({
                            query: recoveryQuery,
                            packet: normalizedPacket,
                            skillPlan,
                        }),
                    };
                    recoveryAttemptSummary.coreCoverageScore = recoveryAttemptSummary.score;
                    delete recoveryAttemptSummary.score;
                    searchVariantAttempts.push(recoveryAttemptSummary);
                    selectedQueryVariantMeta = selectBestSuccessfulQueryVariant({
                        current: selectedQueryVariantMeta,
                        candidate: recoveryAttemptSummary,
                        packet: normalizedPacket,
                        skillPlan,
                    });
                    selectedQueryVariant = selectedQueryVariantMeta?.query || recoveryQuery;
                    decisionList = mergeBedestenDecisionLists(decisionList, recoveryResults);
                    decisionList = dedupeResultsByIdentity(decisionList).slice(0, SIMPLE_MAX_CANDIDATE_LIMIT);
                }
            } catch (error) {
                retrievalAttemptErrors.push({
                    query: recoveryQuery,
                    error: String(error?.code || error?.message || 'zero_result_recovery_failed'),
                });
                phaseAttemptSummary.zero_result_recovery[recoveryQuery] = 0;
                if (isBedestenRateLimitError(error)) {
                    rateLimitedDuringRetrieval = true;
                    break;
                }
            }

            if (decisionList.length >= 15) break;
        }
    }

    const rankingSubdomain = routingProfile?.subdomain
        || normalizedPacket?.caseType
        || skillPlan?.subdomain
        || '';

    let mappedResults = rerankResultsForDomain({
        results: dedupeResultsByIdentity(
        decisionList.map((decision, index) => mapDecisionToResult(
            decision,
            routing.source === 'all' ? 'all' : routing.source,
            index
        ))
        ),
        primaryDomain,
        subdomain: rankingSubdomain,
        targetBirimCodes: rankingTargetBirimCodes,
        routedCourtTypes: routing.courtTypes,
    });
    let compatibilityFilteredResults = mappedResults.filter((result) =>
        passesHardDomainExclusionOnly({
            result,
            primaryDomain,
            routedCourtTypes: routing.courtTypes,
        })
    );
    let relaxedCompatibilityFallbackUsed = false;
    if (compatibilityFilteredResults.length === 0 && mappedResults.length > 0) {
        if (canUseRelaxedCompatibilityFallback({
            results: mappedResults,
            primaryDomain,
            routedCourtTypes: routing.courtTypes,
        })) {
            compatibilityFilteredResults = mappedResults.slice();
            relaxedCompatibilityFallbackUsed = true;
        }
    }
    const hasRankingTargetBirimMatch = (results = []) =>
        rankingTargetBirimCodes.length > 0
        && (Array.isArray(results) ? results : []).some((result) =>
            assessTargetBirimAlignment({
                result,
                targetBirimCodes: rankingTargetBirimCodes,
                primaryDomain,
                subdomain: rankingSubdomain,
            }).matched
        );
    const attemptedQuerySet = () => new Set(
        searchVariantAttempts.map((attempt) => String(attempt?.query || '').trim()).filter(Boolean)
    );
    if (
        rankingTargetBirimCodes.length > 0
        && !hasRankingTargetBirimMatch(compatibilityFilteredResults)
        && !rateLimitedDuringRetrieval
    ) {
        const alreadyAttempted = attemptedQuerySet();
        const targetFamilyRecoveryQueries = zeroResultRecoveryQueries
            .filter((query) => query && !alreadyAttempted.has(String(query).trim()))
            .slice(0, 2);
        phaseAttemptSummary.target_family_recovery.queryCount = targetFamilyRecoveryQueries.length;

        for (const recoveryQuery of targetFamilyRecoveryQueries) {
            throwIfAbortRequested(abortSignal);
            try {
                const recoveryResults = await runSearchAttempt({
                    phrase: recoveryQuery,
                    courtTypes: routing.courtTypes,
                    filters: attemptFilters,
                    birimAdi: '',
                    abortSignal,
                    routingProfile,
                });
                phaseAttemptSummary.target_family_recovery[recoveryQuery] = recoveryResults.length;
                if (recoveryResults.length > 0) {
                    const recoveryAttemptSummary = {
                        query: recoveryQuery,
                        resultCount: recoveryResults.length,
                        order: unifiedRetrievalQueries.length + searchVariantAttempts.length,
                        phase: 'target_family_recovery',
                        ...scoreQueryVariantCoreCoverage({
                            query: recoveryQuery,
                            packet: normalizedPacket,
                            skillPlan,
                        }),
                    };
                    recoveryAttemptSummary.coreCoverageScore = recoveryAttemptSummary.score;
                    delete recoveryAttemptSummary.score;
                    searchVariantAttempts.push(recoveryAttemptSummary);
                    selectedQueryVariantMeta = selectBestSuccessfulQueryVariant({
                        current: selectedQueryVariantMeta,
                        candidate: recoveryAttemptSummary,
                        packet: normalizedPacket,
                        skillPlan,
                    });
                    selectedQueryVariant = selectedQueryVariantMeta?.query || recoveryQuery;
                    decisionList = mergeBedestenDecisionLists(decisionList, recoveryResults);
                    decisionList = dedupeResultsByIdentity(decisionList).slice(0, SIMPLE_MAX_CANDIDATE_LIMIT);
                    mappedResults = rerankResultsForDomain({
                        results: dedupeResultsByIdentity(
                            decisionList.map((decision, index) => mapDecisionToResult(
                                decision,
                                routing.source === 'all' ? 'all' : routing.source,
                                index
                            ))
                        ),
                        primaryDomain,
                        subdomain: rankingSubdomain,
                        targetBirimCodes: rankingTargetBirimCodes,
                        routedCourtTypes: routing.courtTypes,
                    });
                    compatibilityFilteredResults = mappedResults.filter((result) =>
                        passesHardDomainExclusionOnly({
                            result,
                            primaryDomain,
                            routedCourtTypes: routing.courtTypes,
                        })
                    );
                    if (compatibilityFilteredResults.length === 0 && mappedResults.length > 0) {
                        if (canUseRelaxedCompatibilityFallback({
                            results: mappedResults,
                            primaryDomain,
                            routedCourtTypes: routing.courtTypes,
                        })) {
                            compatibilityFilteredResults = mappedResults.slice();
                            relaxedCompatibilityFallbackUsed = true;
                        }
                    }
                    if (hasRankingTargetBirimMatch(compatibilityFilteredResults)) break;
                }
            } catch (error) {
                retrievalAttemptErrors.push({
                    query: recoveryQuery,
                    error: String(error?.code || error?.message || 'target_family_recovery_failed'),
                });
                phaseAttemptSummary.target_family_recovery[recoveryQuery] = 0;
                if (isBedestenRateLimitError(error)) {
                    rateLimitedDuringRetrieval = true;
                    break;
                }
            }
        }
    }
    let karakaziHybridDiagnostics = {
        applied: false,
        reason: 'not_needed',
        count: 0,
    };
    const allowKarakaziHybrid = !['idare', 'vergi', 'anayasa'].includes(primaryDomain);
    if (compatibilityFilteredResults.length < 10 && allowKarakaziHybrid) {
        try {
            const karakaziHybrid = await fetchKarakaziHybridCandidates({
                rawText: rawQuery || domainText || sanitizedRawQuery.text || sanitizedKeyword.text,
                abortSignal,
            });
            karakaziHybridDiagnostics = karakaziHybrid.diagnostics || karakaziHybridDiagnostics;
            if (Array.isArray(karakaziHybrid.results) && karakaziHybrid.results.length > 0) {
                mappedResults = rerankResultsForDomain({
                    results: dedupeResultsByIdentity([
                        ...mappedResults,
                        ...karakaziHybrid.results,
                    ]),
                    primaryDomain,
                    subdomain: rankingSubdomain,
                    targetBirimCodes: rankingTargetBirimCodes,
                    routedCourtTypes: routing.courtTypes,
                });
                compatibilityFilteredResults = mappedResults.filter((result) =>
                    passesHardDomainExclusionOnly({
                        result,
                        primaryDomain,
                        routedCourtTypes: routing.courtTypes,
                    })
                );
                if (compatibilityFilteredResults.length === 0 && mappedResults.length > 0) {
                    if (canUseRelaxedCompatibilityFallback({
                        results: mappedResults,
                        primaryDomain,
                        routedCourtTypes: routing.courtTypes,
                    })) {
                        compatibilityFilteredResults = mappedResults.slice();
                        relaxedCompatibilityFallbackUsed = true;
                    }
                }
            }
        } catch (error) {
            karakaziHybridDiagnostics = {
                applied: false,
                reason: String(error?.message || error || 'karakazi_hybrid_failed'),
                count: 0,
            };
        }
    } else if (!allowKarakaziHybrid) {
        karakaziHybridDiagnostics = {
            applied: false,
            reason: 'disabled_for_danistay_domain',
            count: 0,
        };
    }
    const documentRerankInput = compatibilityFilteredResults
        .sort((left, right) => {
            const leftIndex = Number(left?.__sourceIndex ?? Number.POSITIVE_INFINITY);
            const rightIndex = Number(right?.__sourceIndex ?? Number.POSITIVE_INFINITY);
            if (leftIndex !== rightIndex) return leftIndex - rightIndex;
            return 0;
        });
    const documentRerank = await rerankResultsByDocumentContent({
        results: documentRerankInput,
        primaryDomain,
        querySeedText,
        rawText: domainText,
        queryMode: normalizedPacket?.queryMode,
        source: routing.source === 'all' ? 'yargitay' : routing.source,
        enabled: extraVariantEnabled || officialStrategy.strictVerificationRequired,
        skillPlan,
        agentBundle,
        packet: normalizedPacket,
        userRole,
        abortSignal,
        provider: 'http',
    });
    const scoringContext = {
        rawText: domainText || sanitizedRawQuery.text || rawQuery || keyword,
        querySeedText,
        legalSearchPacket: normalizedPacket,
        primaryDomain,
        userRole,
    };
    const scoredResults = documentRerank.results.map((result, index) => {
        const birimAlignment = assessTargetBirimAlignment({
            result,
            targetBirimCodes: rankingTargetBirimCodes,
            primaryDomain,
            subdomain: rankingSubdomain,
        });
        const factPatternAssessment = computeResultFactPatternAssessment(result);
        const contentFitScore = computeSimpleResultRelevanceScore({
            result,
            primaryDomain,
            subdomain: rankingSubdomain,
            targetSources: routing.courtTypes,
            targetBirimCodes: rankingTargetBirimCodes,
        });
        const applicabilityScore = applyPrecedentApplicabilityScoring({
            result,
            contentFitScore,
            ...scoringContext,
        });
        const evidenceSpanScore = computeEvidenceSpanScore(result);
        return {
            ...result,
            __rankingIndex: index,
            __birimMatched: birimAlignment.matched,
            __birimMatchRank: birimAlignment.matchRank,
            __sameFamilyMismatch: birimAlignment.sameFamilyMismatch,
            candidateScore: contentFitScore,
            evidenceSpanScore,
            factPatternFitScore: factPatternAssessment.score,
            factPatternHitCount: factPatternAssessment.hitCount,
            factPatternHits: factPatternAssessment.hits,
            ...applicabilityScore,
        };
    });
    const sortedPrecisionResults = scoredResults
        .slice()
        .sort((left, right) => {
            const leftBirimMatched = left?.__birimMatched ? 1 : 0;
            const rightBirimMatched = right?.__birimMatched ? 1 : 0;
            if (rightBirimMatched !== leftBirimMatched) return rightBirimMatched - leftBirimMatched;

            if (leftBirimMatched && rightBirimMatched) {
                const leftMatchRank = Number(left?.__birimMatchRank ?? Number.POSITIVE_INFINITY);
                const rightMatchRank = Number(right?.__birimMatchRank ?? Number.POSITIVE_INFINITY);
                if (leftMatchRank !== rightMatchRank) return leftMatchRank - rightMatchRank;
            }

            const leftFamilyMismatch = left?.__sameFamilyMismatch ? 1 : 0;
            const rightFamilyMismatch = right?.__sameFamilyMismatch ? 1 : 0;
            if (leftFamilyMismatch !== rightFamilyMismatch) return leftFamilyMismatch - rightFamilyMismatch;

            const leftEvidenceSpan = Number(left?.evidenceSpanScore || 0);
            const rightEvidenceSpan = Number(right?.evidenceSpanScore || 0);
            if (rightEvidenceSpan !== leftEvidenceSpan) return rightEvidenceSpan - leftEvidenceSpan;

            const leftRelevance = Number(left?.relevanceScore || 0);
            const rightRelevance = Number(right?.relevanceScore || 0);
            if (rightRelevance !== leftRelevance) return rightRelevance - leftRelevance;

            const leftMerged = Number(left?.contentMergedScore || 0);
            const rightMerged = Number(right?.contentMergedScore || 0);
            if (rightMerged !== leftMerged) return rightMerged - leftMerged;

            const leftContent = Number(left?.contentScore || 0);
            const rightContent = Number(right?.contentScore || 0);
            if (rightContent !== leftContent) return rightContent - leftContent;

            return Number(left?.__rankingIndex || 0) - Number(right?.__rankingIndex || 0);
        })
        .map(({
            __rankingIndex,
            __birimMatched,
            __birimMatchRank,
            __sameFamilyMismatch,
            __sourceIndex,
            ...result
        }) => result);
    const defenseResultGate = applyCezaDrugDefenseResultGate({
        results: sortedPrecisionResults,
        primaryDomain,
        rawText: scoringContext.rawText,
        querySeedText,
        legalSearchPacket: normalizedPacket,
        userRole,
    });
    const defendedCandidateResults = defenseResultGate.applied
        ? defenseResultGate.results
        : sortedPrecisionResults;
    const semanticPrecisionGate = applySemanticPrecisionGate({
        results: defendedCandidateResults,
        primaryDomain,
        subdomain: routingProfile?.subdomain || normalizedPacket?.caseType || '',
        negativeConcepts: dedupeList([
            ...(skillPlan?.negativeConcepts || []),
            ...(normalizedPacket?.negativeConcepts || []),
        ]),
        mustConcepts: dedupeList([
            ...(skillPlan?.mustConcepts || []),
            ...(normalizedPacket?.requiredConcepts || []),
        ]),
        denyConcepts: dedupeList([
            ...(routingProfile?.denyConcepts || []),
            ...(skillPlan?.denyConcepts || []),
            ...(normalizedPacket?.negativeConcepts || []),
        ]),
        strictMatchMode: routingProfile?.strictMatchMode || 'query_core',
    });
    const finalCandidateResults = semanticPrecisionGate.applied
        ? semanticPrecisionGate.results
        : defendedCandidateResults;
    const verificationGate = officialStrategy.strictVerificationRequired
        ? applyStrictVerificationGate({
            results: finalCandidateResults,
            strategy: officialStrategy,
        })
        : null;
    const strictPrecisionPreCourtResults = verificationGate
        ? verificationGate.results
        : finalCandidateResults;
    const courtFamilyRejected = strictPrecisionPreCourtResults
        .filter((result) => hasHardCourtFamilyMismatch({
            result,
            primaryDomain,
            routedCourtTypes: routing.courtTypes,
        }))
        .map(summarizeSemanticGateRejection);
    const strictPrecisionResults = courtFamilyRejected.length > 0
        ? strictPrecisionPreCourtResults.filter((result) => !hasHardCourtFamilyMismatch({
            result,
            primaryDomain,
            routedCourtTypes: routing.courtTypes,
        }))
        : strictPrecisionPreCourtResults;
    const qualityAssessment = assessSimpleQuality({
        results: strictPrecisionResults,
        primaryDomain,
        targetSources: routing.courtTypes,
    });
    const sourceCoverageStatus = !routing.supported
        ? 'unsupported'
        : (strictPrecisionResults.length > 0
            ? 'ok'
            : (verificationGate?.zeroResultReason || 'no_candidates'));
    const selectedBirimAdi = selectBirimCodeFromResults({
        results: strictPrecisionResults,
        targetBirimCodes,
        primaryTargetBirimCodes,
        fallbackToTarget: explicitBirimIntent,
        primaryDomain,
        subdomain: rankingSubdomain,
    });

    return {
        supported: true,
        results: strictPrecisionResults,
        source: routing.source,
        legalSearchPacket: normalizedPacket || null,
        aiSearchPlan: resolvedContract.aiSearchPlan || null,
        resolvedContract: {
            legalSearchPacket: normalizedPacket || null,
            aiSearchPlan: resolvedContract.aiSearchPlan || null,
        },
        retrievalDiagnostics: {
            backendMode: 'simple_bedesten',
            queryVariants,
            fallbackUsed: false,
            fallbackReason: null,
            upstream: 'bedesten',
            provider: 'http',
            targetSources: routing.courtTypes,
            primaryDomain,
            agentDomain: agentSignalPlan?.primaryDomain || primaryDomain,
            initialKeyword: String(skillPlan?.initialKeyword || '').trim() || null,
            embeddingQuery: String(skillPlan?.embeddingQuery || agentSignalPlan?.embeddingQuery || '').trim() || null,
            packetApplied: Boolean(normalizedPacket),
            packetPrimaryDomain: normalizedPacket?.primaryDomain || null,
            packetCaseType: normalizedPacket?.caseType || null,
            packetRequiredConceptCount: Array.isArray(normalizedPacket?.requiredConcepts) ? normalizedPacket.requiredConcepts.length : 0,
            officialFieldsApplied: Boolean(normalizedPacket?.officialFields),
            strictVerificationApplied: Boolean(officialStrategy.strictVerificationRequired),
            strictVerificationInferred: Boolean(officialStrategy.inferredStrictVerification),
            defenseResultGateApplied: Boolean(defenseResultGate.applied),
            defenseResultGateRejectedCount: Array.isArray(defenseResultGate.rejected) ? defenseResultGate.rejected.length : 0,
            defenseResultGateRejected: Array.isArray(defenseResultGate.rejected)
                ? defenseResultGate.rejected.slice(0, 5)
                : [],
            semanticPrecisionGateApplied: Boolean(semanticPrecisionGate.applied),
            semanticPrecisionCheckedCount: Number(semanticPrecisionGate.checkedCount || 0),
            semanticPrecisionRejectedCount: Array.isArray(semanticPrecisionGate.rejected) ? semanticPrecisionGate.rejected.length : 0,
            semanticPrecisionRejected: Array.isArray(semanticPrecisionGate.rejected)
                ? semanticPrecisionGate.rejected.slice(0, 5)
                : [],
            courtFamilyGateApplied: courtFamilyRejected.length > 0,
            courtFamilyRejectedCount: courtFamilyRejected.length,
            courtFamilyRejected: courtFamilyRejected.slice(0, 5),
            verifiedCount: verificationGate
                ? verificationGate.verifiedCount
                : strictPrecisionResults.length,
            strictVerificationCheckedCount: verificationGate
                ? verificationGate.checkedCount
                : 0,
            agenticSignalMode: agentSignalPlan?.diagnostics?.mode || null,
            agenticSignalsApplied: Boolean(agentSignalPlan),
            agenticSignalWarnings: agentSignalPlan?.diagnostics?.warnings || [],
            zeroResultRecoveryQueries,
            rawDomainOverride: rawDomainOverride || null,
            domainLocked,
            domainSkillsDisabled,
            domainSafeVariantCount: domainSafeQueryVariants.length,
            rejectedCrossDomainVariantCount: Number(lockedQueryVariantSet?.rejectedCount || 0),
            routingMode: effectiveRoutingMode,
            explicitBirimIntent,
            birimAdiCandidates: targetBirimCodes,
            totalCandidates: compatibilityFilteredResults.length,
            finalMatchedCount: strictPrecisionResults.length,
            zeroResultReason: strictPrecisionResults.length === 0
                ? (verificationGate?.zeroResultReason || 'no_candidates')
                : null,
            compatibilityFilterApplied: compatibilityFilteredResults.length !== mappedResults.length,
            compatibilityFilteredOutCount: Math.max(0, mappedResults.length - compatibilityFilteredResults.length),
            familyRejectCount: Math.max(0, mappedResults.length - compatibilityFilteredResults.length),
            relaxedCompatibilityFallbackUsed,
            contentRerankApplied: documentRerank.diagnostics.applied,
            contentRerankCount: documentRerank.diagnostics.rerankedCount,
            simpleQualityScore: qualityAssessment.score,
            qualityWarnings: qualityAssessment.reasons,
            topFactPatternScore: qualityAssessment.topFactPatternScore,
            topFactPatternHitCount: qualityAssessment.topFactPatternHitCount,
            topFactPatternHits: qualityAssessment.topFactPatternHits,
            topProceduralHitCount: qualityAssessment.topProceduralHitCount,
            proceduralShellBias: qualityAssessment.proceduralShellBias,
            strictPrecisionGateApplied: Boolean(semanticPrecisionGate.applied || verificationGate),
            strictPrecisionThreshold: null,
            searchPhrase: selectedQueryVariant || null,
            searchPhraseSource: null,
            searchVariantMode: null,
            selectedQueryVariant: selectedQueryVariant || null,
            selectedQueryVariantCoreCoverageScore: Number.isFinite(Number(selectedQueryVariantMeta?.coreCoverageScore))
                ? Number(selectedQueryVariantMeta.coreCoverageScore)
                : null,
            searchVariantAttempts: searchVariantAttempts.slice(0, 16),
            retrievalAttemptErrors,
            selectedBirimAdi: selectedBirimAdi || null,
            firstSuccessfulBirimAdi: selectedBirimAdi || null,
            acceptedTopResultDaireler: buildAcceptedTopResultDaireler({
                results: strictPrecisionResults,
                targetBirimCodes,
                primaryDomain,
                subdomain: rankingSubdomain,
            }),
            rejectionReasons: strictPrecisionResults.length > 0 ? [] : [sourceCoverageStatus],
            sourceCoverageStatus,
            phaseAttemptSummary,
            rateLimitedAttemptCount: Math.max(0, bedestenRateLimitAttemptCount - rateLimitedAttemptCountAtStart),
            karakaziHybridDiagnostics,
        },
    };
};

const extractDocumentId = ({ documentId = '', documentUrl = '' } = {}) => {
    const directId = String(documentId || '').trim();
    if (directId) return directId;

    const url = String(documentUrl || '').trim();
    const match = url.match(/\/ictihat\/(\d+)/i) || url.match(/\b(\d{6,})\b/);
    return match?.[1] || '';
};

export const supportsSimpleBedestenDocument = ({
    source = 'all',
    documentId = '',
    documentUrl = '',
} = {}) => {
    const normalizedSource = normalizeSource(source);
    if (normalizedSource === 'anayasa') return Boolean(String(documentUrl || '').trim());
    return Boolean(extractDocumentId({ documentId, documentUrl }));
};

export const getLegalDocumentViaSimpleBedesten = async ({
    source = 'all',
    documentId = '',
    documentUrl = '',
    abortSignal = null,
    provider = 'http',
    skipCliThrottle = false,
} = {}) => {
    throwIfAbortRequested(abortSignal);
    void provider;
    void skipCliThrottle;
    if (normalizeSource(source) === 'anayasa') {
        const directUrl = String(documentUrl || '').trim();
        if (!directUrl) {
            const error = new Error('anayasa_document_missing_url');
            error.code = 'simple_anayasa_document_missing_url';
            throw error;
        }

        const html = await fetchTextWithTimeout(directUrl, abortSignal);
        return {
            documentId: '',
            document: convertHtmlToSimpleMarkdown(html),
            sourceUrl: directUrl,
            mimeType: 'text/html',
            diagnostics: {
                backendMode: 'simple_bedesten',
                fallbackUsed: false,
                fallbackReason: null,
                upstream: 'anayasa',
                source: 'anayasa',
                provider: 'http',
            },
        };
    }
    const resolvedDocumentId = extractDocumentId({ documentId, documentUrl });
    if (!resolvedDocumentId) {
        const error = new Error('documentId veya gecerli Bedesten URL gereklidir.');
        error.code = 'simple_bedesten_document_missing_id';
        throw error;
    }

    const response = await postJsonWithTimeout(DOCUMENT_ENDPOINT, {
        data: { documentId: resolvedDocumentId },
        applicationName: 'UyapMevzuat',
    }, abortSignal);

    const mimeType = String(response?.data?.mimeType || '').trim() || 'application/octet-stream';
    const encodedContent = String(response?.data?.content || '').trim();

    if (!encodedContent) {
        throw new Error('Bedesten dokuman icerigi bos dondu.');
    }

    const contentBytes = Buffer.from(encodedContent, 'base64');
    let document = '';

    if (mimeType === 'text/html') {
        document = convertHtmlToSimpleMarkdown(contentBytes.toString('utf-8'));
    } else if (mimeType.startsWith('text/')) {
        document = contentBytes.toString('utf-8').trim();
    } else {
        document = `Desteklenmeyen belge turu: ${mimeType}. Kaynak URL: https://mevzuat.adalet.gov.tr/ictihat/${resolvedDocumentId}`;
    }

    return {
        documentId: resolvedDocumentId,
        document,
        sourceUrl: `https://mevzuat.adalet.gov.tr/ictihat/${resolvedDocumentId}`,
        mimeType,
        diagnostics: {
            backendMode: 'simple_bedesten',
            fallbackUsed: false,
            fallbackReason: null,
            upstream: 'bedesten',
            source: normalizeSource(source),
            provider: 'http',
        },
    };
};

export const __testables = {
    resolveCourtTypes,
    resolveRoutedCourtTypes,
    inferPrimaryDomain,
    resolveTargetBirimCodes,
    expandBirimAdiCode,
    buildUnifiedRetrievalQueries,
    buildRawConceptCoverageQueries,
    buildZeroResultRecoveryQueries,
    selectBirimCodeFromResults,
    hasCezaDrugPossessionDefenseIntent,
    buildCezaDefenseOutcomeVariants,
    isCezaDrugDefenseSearchContext,
    assessCezaDrugDefenseResultGate,
    applyCezaDrugDefenseResultGate,
    buildCezaFocusedVariants,
    buildDomainFocusedVariants,
    buildDocumentRerankSignals,
    scoreDocumentAgainstSignals,
    scoreQueryVariantCoreCoverage,
    selectBestSuccessfulQueryVariant,
    rerankResultsByDocumentContent,
    assessSimpleQuality,
    compactSimpleLegalQuery,
    buildQuotedRequiredPhraseVariant,
    buildRequiredTermVariant,
    rerankResultsForDomain,
    convertHtmlToSimpleMarkdown,
    computeSimpleResultRelevanceScore,
    computeEvidenceSpanScore,
    passesStrictQueryPrecisionGate,
    extractAnayasaLinks,
    extractDocumentId,
    resolveSimpleBedestenProvider,
    getBedestenRateLimitDelayMs,
    DOMAIN_SUBSTANTIVE_SIGNAL_MAP,
};
