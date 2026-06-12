import {
    getLegalPartyRoleOutcomeTerms,
    resolveLegalPartyRoleTarget,
} from './legal-party-roles.js';

const normalizeProfileText = (value = '') => String(value || '')
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0131/g, 'i')
    .replace(/[^a-z0-9\s./-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const STOPWORDS = new Set([
    've', 'veya', 'ile', 'icin', 'ama', 'fakat', 'ancak', 'gibi', 'olan', 'olarak',
    'bir', 'bu', 'su', 'o', 'daha', 'kadar', 'sonra', 'once', 'tum', 'her',
    'dosya', 'dosyada', 'kapsaminda', 'nedeniyle', 'sebebiyle', 'dolayi', 'uzerinde',
    'sonrasinda', 'hakkinda', 'gore', 'talep', 'talebi', 'istem', 'istemi', 'dava',
    'davasi', 'karar', 'karari', 'mahkeme', 'mahkemesi', 'ilgili', 'hukuki',
    'emsal', 'ara', 'arama', 'bul', 'getir', 'lutfen', 'muvekkil', 'metin',
    'aranan', 'yargitay', 'danistay', 'anayasa', 'birlikte', 'arasinda',
]);

const DRAFTING_NOISE = new Set([
    'dilekce', 'savunma', 'sozlesme', 'taslak', 'hazirla', 'olustur', 'uret',
    'yaz', 'detayli', 'yardim', 'haklarini', 'koruyacak',
    'kavramlarini', 'degerlendiren', 'etmektedir', 'edilmektedir', 'yapilmistir',
    'kararidir', 'kararlaridir',
]);

const SHORT_LEGAL_TOKENS = new Set([
    'tck', 'cmk', 'hmk', 'tmk', 'tbk', 'iik', 'ttk', 'vuk', 'iyuk', 'sgk', 'aym', 'bam',
    'kdv', 'otv', 'is', 'ifa',
]);

const LEGAL_ANCHOR_TOKENS = new Set([
    'suc', 'ceza', 'sanik', 'supheli', 'delil', 'ispat', 'beraat', 'mahkumiyet',
    'tazminat', 'tazminati', 'alacak', 'alacagi', 'rucu', 'kusur', 'fesih',
    'tahliye', 'kira', 'temerrut', 'gecikme', 'arsa', 'yuklenici', 'eksik',
    'ayipli', 'ifa', 'tapu', 'miras', 'nafaka', 'velayet', 'haciz', 'itiraz',
    'takip', 'tarhiyat', 'vergi', 'fatura', 'kdv', 'ziya', 'ziyai', 'ruhsat',
    'imar', 'ihale', 'marka', 'konkordato', 'kurul', 'pay', 'zincirleme',
    'meslek', 'hastaligi', 'orani', 'cinsel', 'taciz', 'madde', 'ticareti',
    'uyusturucu', 'eser', 'sozlesmesi', 'bedel', 'indirimi', 'onarim', 'gideri',
    'insaat', 'imalat', 'teslim', 'karsiligi', 'magdur', 'beyani', 'dijital',
    'mesaj', 'performans', 'gecersiz', 'objektif', 'kriter', 'savunma',
    'disiplin', 'hakki', 'olcululuk', 'gumruk', 'kiymeti', 'royalti', 'ithalat',
    'norm', 'denetimi', 'belirlilik', 'esitlik', 'aykirilik', 'sakli', 'tenkis',
    'istirdat', 'uzaklastirma', 'zorlama', 'onay',
]);

const CANONICAL_LEGAL_PHRASE_RULES = [
    {
        test: /\beser sozlesme\w*\b/,
        phrases: [
            ['eser sozlesmesi'],
            [/ayipli is\b/, 'ayipli is'],
            [/eksik (?:is|ifa|imalat)\b/, 'eksik is'],
            [/bedel indirim\w*\b/, 'bedel indirimi'],
            [/onarim gider\w*\b/, 'onarim gideri'],
        ],
    },
    {
        test: /\b(?:arsa payi karsiligi insaat|kat karsiligi insaat)\b/,
        phrases: [
            ['arsa payi karsiligi insaat'],
            [/kat karsiligi insaat\b/, 'kat karsiligi insaat'],
            [/yuklenici|muteahhit/, 'yuklenici'],
            [/gecikme tazminat\w*\b/, 'gecikme tazminati'],
            [/(?:gec|geç) teslim\b/, 'gec teslim'],
            [/eksik imalat\b/, 'eksik imalat'],
            [/eksik ifa\b/, 'eksik ifa'],
            [/ayipli is\b/, 'ayipli is'],
        ],
    },
    {
        test: /\b(?:6284|uzaklastirma|zorlama hapsi|tedbir ihlali|ortak konut|musterek konut)\b/,
        phrases: [
            [/\b6284\b|\b6284 sayili kanun\b/, '6284'],
            [/uzaklastirma(?: tedbiri)?\b/, 'uzaklastirma'],
            [/zorlama hapsi\b/, 'zorlama hapsi'],
            [/tedbir ihlali\b|tedbir kararina aykirilik\b/, 'tedbir ihlali'],
            [/(?:ortak|musterek) konut\b/, 'ortak konut'],
        ],
    },
    {
        test: /\b(?:270 saat|fazla calisma|fazla mesai|iscinin onayi|yazili onay)\b/,
        phrases: [
            [/270 saat\b/, '270 saat'],
            [/fazla calisma\b|fazla mesai\b/, 'fazla calisma'],
            [/(?:iscinin|isçinin)\s+(?:yazili\s+)?onayi\b|fazla calisma onayi\b|yazili onay\b/, 'iscinin onayi'],
            [/bordro\b/, 'bordro'],
            [/puantaj\b/, 'puantaj'],
        ],
    },
    {
        test: /\b(?:tck 105|cinsel taciz)\b/,
        phrases: [
            [/tck 105\b/, 'tck 105'],
            [/cinsel taciz\b/, 'cinsel taciz'],
            [/magdur beyan\w*\b/, 'magdur beyani'],
            [/(?:dijital mesaj|mesaj delili|ekran goruntusu)/, 'dijital mesaj delili'],
        ],
    },
    {
        test: /\b(?:ise iade|feshin gecersiz|gecersiz fesih|performans dusuklugu|performans yetersizligi)\b/,
        phrases: [
            [/ise iade\b/, 'ise iade'],
            [/(?:gecersiz fesih|feshin gecersiz\w*)/, 'gecersiz fesih'],
            [/performans (?:dusuklugu|yetersizligi|feshi)/, 'performans dusuklugu'],
            [/savunma alinmadan fesih|savunma alinmam\w*|savunmasi alinmam\w*/, 'savunma alinmadan fesih'],
            [/objektif kriter|olculebilir kriter|performans kriter/, 'objektif kriter'],
        ],
    },
    {
        test: /\b(?:657|disiplin cezasi|savunma hakki)\b/,
        phrases: [
            [/\b657\b|\b657 sayili kanun\b/, '657'],
            [/disiplin ceza\w*\b/, 'disiplin cezasi'],
            [/savunma hak\w*\b/, 'savunma hakki'],
            [/olcululuk\b/, 'olcululuk'],
        ],
    },
    {
        test: /\b(?:gumruk kiymeti|royalti|ithalat vergileri|4458)\b/,
        phrases: [
            [/gumruk kiymet\w*\b/, 'gumruk kiymeti'],
            [/royalti odeme\w*\b/, 'royalti odemesi'],
            [/ithalat vergi\w*\b/, 'ithalat vergileri'],
            [/\b4458 sayili gumruk kanun\w*\b/, '4458 sayili gumruk kanunu'],
        ],
    },
    {
        test: /\b(?:norm denetimi|belirlilik ilkesi|esitlik ilkesi|anayasaya aykirilik)\b/,
        phrases: [
            [/norm denetim\w*\b/, 'norm denetimi'],
            [/belirlilik ilke\w*\b/, 'belirlilik ilkesi'],
            [/esitlik ilke\w*\b/, 'esitlik ilkesi'],
            [/anayasaya aykirilik\b|aykirilik iddiasi\b/, 'anayasaya aykirilik'],
        ],
    },
    {
        test: /\b(?:tenkis|sakli pay|vasiyetname|tereke)\b/,
        phrases: [
            [/tenkis\b/, 'tenkis'],
            [/sakli pay\b/, 'sakli pay'],
            [/miras pay\w*\b/, 'miras payi'],
            [/vasiyetname\b/, 'vasiyetname'],
            [/tereke\b/, 'tereke'],
        ],
    },
    {
        test: /\b(?:menfi tespit|istirdat|cari hesap|itirazin iptali)\b/,
        phrases: [
            [/menfi tespit\b/, 'menfi tespit'],
            [/istirdat\b/, 'istirdat'],
            [/cari hesap\b/, 'cari hesap'],
            [/itirazin iptali\b/, 'itirazin iptali'],
        ],
    },
    {
        test: /\b(?:sahte fatura|kdv indirimi|vergi ziyai|resen tarh|tarhiyat)\b/,
        phrases: [
            [/sahte fatura\b/, 'sahte fatura'],
            [/kdv indirim\w*\b/, 'kdv indirimi'],
            [/vergi ziya\w*\b/, 'vergi ziyai'],
            [/resen tarh\w*\b/, 'resen tarhiyat'],
        ],
    },
];

const STATUTE_REGEXES = [
    /\b(?:tck|cmk|hmk|tmk|tbk|i\s*i\s*k|iik|ttk|vuk|iyuk|sgk|kvkk|fsek|kmk|anayasa)\s*\d{1,4}(?:\/\d{1,3}(?:-[a-z])?)?\b/g,
    /\b\d{3,4}\s+sayili\s+[a-z0-9\s]{2,32}?\s+(?:kanun|kanunu)\b/g,
    /\b(?:madde|m\.?)\s*\d{1,4}(?:\/\d{1,3})?\b/g,
];

const IDENTIFIER_REGEXES = [
    /\b(?:e\.?|esas)\s*\d{4}\s*\/\s*\d{1,8}\b/g,
    /\b(?:k\.?|karar)\s*\d{4}\s*\/\s*\d{1,8}\b/g,
    /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g,
];

const SOURCE_BY_DOMAIN = {
    ceza: 'yargitay',
    is_hukuku: 'yargitay',
    icra: 'yargitay',
    aile: 'yargitay',
    ticaret: 'yargitay',
    miras: 'yargitay',
    tuketici: 'yargitay',
    borclar: 'yargitay',
    gayrimenkul: 'yargitay',
    idare: 'danistay',
    vergi: 'danistay',
    anayasa: 'anayasa',
};

const dedupe = (items = [], limit = 50) => {
    const output = [];
    const seen = new Set();
    for (const item of Array.isArray(items) ? items : [items]) {
        const text = collapseRepeatedProfilePhrase(String(item || '').replace(/\s+/g, ' ').trim());
        const key = normalizeProfileText(text);
        if (!text || !key || seen.has(key)) continue;
        seen.add(key);
        output.push(text);
        if (output.length >= limit) break;
    }
    return output;
};

const collapseRepeatedProfilePhrase = (value = '') => {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length < 4 || tokens.length % 2 !== 0) return normalized;
    const half = tokens.length / 2;
    const left = normalizeProfileText(tokens.slice(0, half).join(' '));
    const right = normalizeProfileText(tokens.slice(half).join(' '));
    return left && left === right ? tokens.slice(0, half).join(' ') : normalized;
};

const compactJoin = (items = []) => dedupe(items).join(' ').replace(/\s+/g, ' ').trim();

const getProfileRoleTarget = (userRole = '', contextText = '', primaryDomain = '') => {
    return resolveLegalPartyRoleTarget({
        userRole,
        contextText,
        primaryDomain,
    }).target;
};

const extractMatches = (text = '', regexes = []) => {
    const normalized = normalizeProfileText(text);
    return dedupe(regexes.flatMap((regex) => normalized.match(regex) || []), 16);
};

const inferStatuteRefsFromContext = ({ primaryDomain = '', contextText = '' } = {}) => {
    const normalized = normalizeProfileText(contextText);
    const domain = normalizeProfileText(primaryDomain);
    const refs = [];

    if (
        domain === 'borclar'
        && /\bkira\b|\bkiraci\b|\bkiralanan\b/.test(normalized)
        && /\b(odemiyor|odenmedi|odemez|odemedigi|temerrut|ihtar|tahliye)\b/.test(normalized)
    ) {
        refs.push('tbk 315');
    }

    if (domain === 'ceza' && /\buyusturucu\b/.test(normalized)) {
        const hasDrugTrade = /\b(ticaret|ticareti|satis|satma|nakletme|sevk|temin)\b/.test(normalized);
        if (hasDrugTrade) refs.push('tck 188');
        if (!hasDrugTrade && /\b(kullanmak|kullanim|bulundurma|icmek)\b/.test(normalized)) refs.push('tck 191');
    }

    return dedupe(refs, 6);
};

const isSignalToken = (token = '') => {
    const normalized = normalizeProfileText(token);
    if (!normalized || STOPWORDS.has(normalized) || DRAFTING_NOISE.has(normalized)) return false;
    return normalized.length >= 4 || SHORT_LEGAL_TOKENS.has(normalized) || /\d/.test(normalized);
};

const cleanPhraseToken = (token = '') =>
    normalizeProfileText(token).replace(/^[./-]+|[./-]+$/g, '').trim();

const countOccurrences = (context = '', phrase = '') => {
    const normalizedContext = normalizeProfileText(context);
    const normalizedPhrase = normalizeProfileText(phrase);
    if (!normalizedContext || !normalizedPhrase) return 0;
    let count = 0;
    let offset = 0;
    while (offset < normalizedContext.length) {
        const index = normalizedContext.indexOf(normalizedPhrase, offset);
        if (index === -1) break;
        count += 1;
        offset = index + Math.max(1, normalizedPhrase.length);
    }
    return count;
};

const scorePhrase = (phrase = '', context = '') => {
    const normalized = normalizeProfileText(phrase);
    if (!normalized) return 0;
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens.length > 5) return 0;
    if (tokens.some((token) => STOPWORDS.has(token))) return 0;

    let score = {
        1: 4,
        2: 30,
        3: 32,
        4: 30,
        5: 18,
    }[tokens.length] || 0;
    if (STATUTE_REGEXES.some((regex) => {
        regex.lastIndex = 0;
        return regex.test(normalized);
    })) score += 40;
    if (tokens.some((token) => SHORT_LEGAL_TOKENS.has(token))) score += 18;
    const anchorHits = tokens.filter((token) => LEGAL_ANCHOR_TOKENS.has(token) || SHORT_LEGAL_TOKENS.has(token)).length;
    if (anchorHits > 0) score += Math.min(42, anchorHits * 14);
    if (tokens.length === 2 && anchorHits === 2) score += 36;
    if (/(suc|tazminat|fesih|iptal|tahliye|alacak|muvazaa|delil|ispat|zamanasimi|itiraz|takip|ruhsat|tarhiyat|vergi|nafaka|velayet|miras|tapu|kira|ihale|rucu|kusur|arsa|yuklenici|temerrut|eksik|ayipli|gecikme|fatura|kdv|ziya|meslek|hastaligi|cinsel|taciz|madde|ticareti|uyusturucu)/.test(normalized)) {
        score += 16;
    }
    if (context.includes(normalized)) score += Math.min(24, normalized.length / 2);
    const occurrenceCount = countOccurrences(context, normalized);
    if (occurrenceCount > 1) score += Math.min(24, occurrenceCount * 8);
    return score;
};

const extractCandidatePhrases = (text = '', limit = 12) => {
    const normalized = normalizeProfileText(text);
    const tokens = normalized
        .split(/\s+/)
        .map(cleanPhraseToken)
        .filter(isSignalToken);
    const phrases = [];

    for (let size = 5; size >= 1; size -= 1) {
        for (let index = 0; index <= tokens.length - size; index += 1) {
            const phrase = tokens.slice(index, index + size).join(' ');
            const score = scorePhrase(phrase, normalized);
            if (score <= 0) continue;
            phrases.push({ phrase, score, index });
        }
    }

    return phrases
        .sort((left, right) => {
            if (right.score !== left.score) return right.score - left.score;
            return left.index - right.index;
        })
        .map((item) => item.phrase)
        .filter((phrase, index, list) => {
            const key = normalizeProfileText(phrase);
            return list.findIndex((candidate) => {
                const candidateKey = normalizeProfileText(candidate);
                return candidateKey === key || candidateKey.includes(key) || key.includes(candidateKey);
            }) === index;
        })
        .slice(0, limit);
};

const extractCompactLegalPhrases = (text = '', limit = 18) => {
    const normalized = normalizeProfileText(text);
    const tokens = normalized
        .split(/\s+/)
        .map(cleanPhraseToken)
        .filter(isSignalToken);
    const phrases = [];

    for (let size = 2; size <= 3; size += 1) {
        for (let index = 0; index <= tokens.length - size; index += 1) {
            const slice = tokens.slice(index, index + size);
            if (!slice.some((token) => LEGAL_ANCHOR_TOKENS.has(token) || SHORT_LEGAL_TOKENS.has(token))) continue;
            const phrase = slice.join(' ');
            const score = scorePhrase(phrase, normalized) + 12;
            if (score <= 0) continue;
            phrases.push({ phrase, score, index });
        }
    }

    return phrases
        .sort((left, right) => {
            if (right.score !== left.score) return right.score - left.score;
            return left.index - right.index;
        })
        .map((item) => item.phrase)
        .filter((phrase, index, list) => {
            const key = normalizeProfileText(phrase);
            return list.findIndex((candidate) => normalizeProfileText(candidate) === key) === index;
        })
        .slice(0, limit);
};

const extractCanonicalLegalPhrases = (text = '', limit = 18) => {
    const normalized = normalizeProfileText(text);
    if (!normalized) return [];

    const phrases = [];
    const addPhrase = (value = '') => {
        const phrase = normalizeProfileText(value);
        if (!phrase) return;
        phrases.push(phrase);
    };

    for (const rule of CANONICAL_LEGAL_PHRASE_RULES) {
        if (!rule?.test?.test(normalized)) continue;
        for (const entry of rule.phrases || []) {
            if (Array.isArray(entry) && entry.length === 1) {
                addPhrase(entry[0]);
                continue;
            }

            const [matcher, phrase] = entry;
            if (matcher instanceof RegExp) {
                matcher.lastIndex = 0;
                if (matcher.test(normalized)) addPhrase(phrase);
                continue;
            }

            if (normalizeProfileText(matcher) && normalized.includes(normalizeProfileText(matcher))) {
                addPhrase(phrase);
            }
        }
    }

    return dedupe(phrases, limit);
};

const normalizeRequiredConcepts = (packet = null) => dedupe([
    ...(Array.isArray(packet?.requiredConcepts) ? packet.requiredConcepts : []),
    ...(Array.isArray(packet?.retrievalConcepts) ? packet.retrievalConcepts : []),
    ...(Array.isArray(packet?.canonicalRequiredConcepts) ? packet.canonicalRequiredConcepts : []),
], 10);

const normalizeSupportConcepts = (packet = null) => dedupe([
    ...(Array.isArray(packet?.supportConcepts) ? packet.supportConcepts : []),
    ...(Array.isArray(packet?.evidenceConcepts) ? packet.evidenceConcepts : []),
], 10);

const buildRequiredVariant = (concepts = []) => dedupe(concepts, 4)
    .map((concept) => {
        const normalized = normalizeProfileText(concept);
        if (!normalized) return '';
        return normalized.includes(' ') || /\d/.test(normalized)
            ? `+"${normalized}"`
            : `+${normalized}`;
    })
    .filter(Boolean)
    .join(' ');

const buildExactVariant = (concept = '') => {
    const normalized = normalizeProfileText(concept);
    return normalized ? `"${normalized}"` : '';
};

const resolvePrimaryDomain = (primaryDomain = '', packet = null, text = '') => {
    const explicit = normalizeProfileText(primaryDomain || packet?.primaryDomain || '');
    if (explicit) return explicit;
    const normalized = normalizeProfileText(text);
    if (/\b(vergi|tarhiyat|kdv|gumruk|vuk)\b/.test(normalized)) return 'vergi';
    if (/\b(idare|idari|imar|ruhsat|belediye|ihale)\b/.test(normalized)) return 'idare';
    if (/\b(tck|cmk|sanik|supheli|suc|ceza)\b/.test(normalized)) return 'ceza';
    if (/\b(isci|isveren|fesih|kidem|ihbar|ise iade)\b/.test(normalized)) return 'is_hukuku';
    if (/\b(icra|takip|itiraz|haciz|borclu|alacakli)\b/.test(normalized)) return 'icra';
    return 'genel_hukuk';
};

const buildSemanticQuery = ({
    primaryDomain = '',
    coreConcepts = [],
    supportConcepts = [],
    rawText = '',
    querySeedText = '',
    packet = null,
} = {}) => compactJoin([
    primaryDomain && primaryDomain !== 'genel_hukuk' ? `${primaryDomain} emsal karar aramasi` : 'emsal karar aramasi',
    packet?.caseType,
    packet?.coreIssue,
    ...coreConcepts.slice(0, 5),
    ...supportConcepts.slice(0, 4),
    querySeedText,
    rawText,
]).slice(0, 1600);

const buildQueryVariants = ({
    coreConcepts = [],
    supportConcepts = [],
    statuteRefs = [],
    identifiers = [],
    roleTarget = 'neutral',
} = {}) => {
    const outcomeTerms = getLegalPartyRoleOutcomeTerms(roleTarget);
    const core = dedupe([...statuteRefs, ...coreConcepts], 8);
    const support = dedupe(supportConcepts, 6);
    const variants = [
        buildRequiredVariant(core.slice(0, 4)),
        buildRequiredVariant([...core.slice(0, 2), ...support.slice(0, 1)]),
        buildRequiredVariant([...core.slice(0, 2), ...outcomeTerms.slice(0, 1)]),
        compactJoin([...core.slice(0, 4), ...support.slice(0, 2)]),
        ...core.slice(0, 5).map(buildExactVariant),
        ...identifiers.slice(0, 2),
    ];

    if (roleTarget !== 'neutral') {
        variants.push(compactJoin([...core.slice(0, 2), ...outcomeTerms.slice(0, 3)]));
    }

    return dedupe(variants.filter(Boolean), 10);
};

export const buildLegalQueryProfile = ({
    primaryDomain = '',
    rawText = '',
    querySeedText = '',
    caseType = '',
    packet = null,
    userRole = '',
} = {}) => {
    const contextText = compactJoin([
        rawText,
        querySeedText,
        caseType,
        packet?.caseType,
        packet?.searchSeedText,
        packet?.coreIssue,
        packet?.hukukiMesele,
        ...(Array.isArray(packet?.searchVariants) ? packet.searchVariants.map((variant) => variant?.query || '') : []),
        ...normalizeRequiredConcepts(packet),
        ...normalizeSupportConcepts(packet),
    ]);
    const domain = resolvePrimaryDomain(primaryDomain, packet, contextText);
    const roleTarget = getProfileRoleTarget(userRole, contextText, domain);
    const explicitStatuteRefs = extractMatches(contextText, STATUTE_REGEXES);
    const inferredStatuteRefs = inferStatuteRefsFromContext({
        primaryDomain: domain,
        contextText,
    });
    const statuteRefs = dedupe([...explicitStatuteRefs, ...inferredStatuteRefs], 16);
    const identifiers = extractMatches(contextText, IDENTIFIER_REGEXES);
    const packetRequired = normalizeRequiredConcepts(packet);
    const packetSupport = normalizeSupportConcepts(packet);
    const canonicalLegalPhrases = extractCanonicalLegalPhrases(contextText, 18);
    const compactLegalPhrases = extractCompactLegalPhrases(contextText, 18);
    const generatedPhrases = extractCandidatePhrases(contextText, 14);
    const coreConcepts = dedupe([
        ...statuteRefs,
        ...packetRequired,
        ...canonicalLegalPhrases,
        ...compactLegalPhrases,
        ...generatedPhrases,
    ], 12);
    const supportConcepts = dedupe([
        ...packetSupport,
        ...generatedPhrases.filter((phrase) => !coreConcepts.some((core) => normalizeProfileText(core) === normalizeProfileText(phrase))),
    ], 12);
    const negativeConcepts = dedupe(Array.isArray(packet?.negativeConcepts) ? packet.negativeConcepts : [], 8);
    const queryVariants = buildQueryVariants({
        coreConcepts,
        supportConcepts,
        statuteRefs,
        identifiers,
        roleTarget,
    });

    return {
        id: coreConcepts.length > 0 ? `generated_${domain}` : null,
        primaryDomain: domain,
        sourcePolicy: SOURCE_BY_DOMAIN[domain] || 'all',
        roleTarget,
        exactIdentifiers: identifiers,
        statuteRefs,
        mustConcepts: coreConcepts,
        coreConcepts,
        supportConcepts,
        negativeConcepts,
        queryVariants,
        bm25Query: queryVariants[0] || compactJoin(coreConcepts.slice(0, 4)),
        semanticQuery: buildSemanticQuery({
            primaryDomain: domain,
            coreConcepts,
            supportConcepts,
            rawText,
            querySeedText,
            packet,
        }),
        diagnostics: {
            mode: 'generated_profile',
            manualProfile: false,
            canonicalPhraseCount: canonicalLegalPhrases.length,
            generatedPhraseCount: generatedPhrases.length,
            compactPhraseCount: compactLegalPhrases.length,
            statuteRefCount: statuteRefs.length,
            explicitStatuteRefCount: explicitStatuteRefs.length,
            inferredStatuteRefCount: inferredStatuteRefs.length,
            exactIdentifierCount: identifiers.length,
        },
    };
};

export const getLegalQueryProfileQueries = (input = {}) =>
    buildLegalQueryProfile(input).queryVariants;

export const __testables = {
    normalizeProfileText,
    getProfileRoleTarget,
    extractCandidatePhrases,
    extractCompactLegalPhrases,
    extractCanonicalLegalPhrases,
    extractMatches,
    inferStatuteRefsFromContext,
    buildQueryVariants,
};
