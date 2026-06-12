const normalizeSignal = (value = '') => String(value || '')
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0131/g, 'i')
    .replace(/[^a-z0-9\s./-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const SIGNAL_STOPWORDS = new Set([
    've', 'veya', 'ile', 'icin', 'olan', 'olarak', 'bir', 'bu', 'su', 'karar', 'karari',
    'dava', 'davasi', 'istem', 'talep', 'dosya', 'dosyada', 'hakkinda',
]);

const tokenizeSignal = (value = '') =>
    normalizeSignal(value)
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 3 && !SIGNAL_STOPWORDS.has(token));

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

export const signalMatchesConcept = (signals = [], concept = '') => {
    const normalizedConcept = normalizeSignal(concept);
    const normalizedSignals = (Array.isArray(signals) ? signals : [signals])
        .map((signal) => normalizeSignal(signal))
        .filter(Boolean);
    if (!normalizedConcept || normalizedSignals.length === 0) return false;
    if (normalizedSignals.some((signal) => signal.includes(normalizedConcept))) return true;

    const conceptTokens = tokenizeSignal(normalizedConcept);
    if (conceptTokens.length === 0) return false;
    const signalTokens = tokenizeSignal(normalizedSignals.join(' '));
    if (signalTokens.length === 0) return false;

    const hitCount = conceptTokens.filter((token) =>
        signalTokens.some((signalToken) => tokenLooselyMatches(token, signalToken))
    ).length;
    const requiredHits = conceptTokens.length <= 3
        ? conceptTokens.length
        : Math.max(3, Math.ceil(conceptTokens.length * 0.7));
    return hitCount >= requiredHits;
};

const inferCompositeSignals = (signals = []) => {
    const haystack = ` ${normalizeSignal(signals.join(' '))} `;
    const includes = (term = '') => haystack.includes(` ${normalizeSignal(term)} `);
    const contains = (term = '') => haystack.includes(normalizeSignal(term));
    const inferred = [];

    if (includes('is') && includes('kazasi')) {
        inferred.push('is kazasi');
    }
    if (includes('kullanmak') && includes('bulundurma')) {
        inferred.push('kullanmak icin bulundurma');
    }
    if (includes('kullanim') && (includes('siniri') || includes('kisisel'))) {
        inferred.push('kisisel kullanim');
        inferred.push('kisisel kullanim siniri');
    }
    if (includes('270') && (includes('saat') || includes('mesai') || includes('calisma'))) {
        inferred.push('270 saat');
    }
    if (includes('ucret') && (includes('hesap') || includes('kayit') || includes('kayitlari'))) {
        inferred.push('bordro');
    }
    if (includes('6284') && (includes('tedbir') || includes('ihlal') || includes('koruyucu'))) {
        inferred.push('uzaklastirma');
    }
    if (includes('6284') && includes('konut')) {
        inferred.push('ortak konut');
    }
    if (includes('6284') && (includes('tedbir') || includes('koruyucu'))) {
        inferred.push('koruyucu tedbir');
    }
    if (includes('ayipli') && (includes('tuketici') || includes('haklar') || includes('bedel'))) {
        inferred.push('ayipli mal');
    }
    if (includes('kiymet') && includes('takdiri')) {
        inferred.push('kiymet takdiri');
    }
    if (includes('icra') && includes('borcun') && includes('bulunmadigi')) {
        inferred.push('menfi tespit');
    }
    if (includes('kamu') && includes('ihale')) {
        inferred.push('kamu ihalesi');
    }
    if (includes('dusuk') && includes('teklif')) {
        inferred.push('asiri dusuk teklif');
    }
    if (includes('para') && includes('cezasi')) {
        inferred.push('para cezasi');
    }
    if (includes('kademe') && includes('disiplin')) {
        inferred.push('kademe ilerlemesi');
    }
    if (includes('belge') && (includes('sahte') || includes('fatura'))) {
        inferred.push('yaniltici belge');
    }
    if (includes('sahte') && includes('fatura')) {
        inferred.push('sahte fatura');
    }
    if ((includes('kdv') || (includes('katma') && includes('deger') && includes('vergisi'))) && contains('indirim')) {
        inferred.push('kdv indirimi');
    }
    if (includes('vergi') && contains('ziya')) {
        inferred.push('vergi ziya');
    }
    if (includes('tarhiyat')) {
        inferred.push('resen tarhiyat');
    }
    if (includes('ispat') && includes('yuku')) {
        inferred.push('ispat yuku');
    }
    if (includes('tbk') && includes('350')) {
        inferred.push('tbk 350');
    }
    if ((includes('ihtiyac') && contains('tahliye')) || contains('kiralananin tahliye')) {
        inferred.push('ihtiyac nedeniyle tahliye');
    }
    if (contains('kiralanan')) {
        inferred.push('kiralanan');
    }
    if (includes('pay') && includes('sahipligi')) {
        inferred.push('pay sahipligi');
    }
    if (includes('cagri') && includes('usulsuzlugu')) {
        inferred.push('cagri usulsuzlugu');
    }
    if (includes('imar') && includes('plani')) {
        inferred.push('imar plani');
    }
    if (includes('yapi') && includes('ruhsati')) {
        inferred.push('yapi ruhsati');
    }
    if (includes('kazanilmis') && includes('hak')) {
        inferred.push('kazanilmis hak');
    }
    if (includes('hakki') && (includes('anayasa') || includes('adil') || includes('yargilanma'))) {
        inferred.push('hak ihlali');
    }
    if (includes('uyusturucu') && (includes('ticareti') || includes('ticaret'))) {
        inferred.push('uyusturucu madde ticareti');
    }
    if (includes('tck') && includes('188')) inferred.push('tck 188');
    if (includes('tck') && includes('191')) inferred.push('tck 191');

    const hasConstructionContractContext = includes('insaat')
        && includes('yuklenici')
        && (contains('sozlesme') || (includes('bagimsiz') && includes('bolum')))
        && (
            (includes('eksik') && includes('ifa'))
            || (includes('ayipli') && includes('is'))
            || (includes('bagimsiz') && includes('bolum'))
        );
    if (hasConstructionContractContext) {
        inferred.push('arsa payi karsiligi insaat');
    }
    if (
        hasConstructionContractContext
        && includes('tazminati')
        && (includes('teslim') || includes('gec') || contains('gecikme') || contains('temerrut'))
    ) {
        inferred.push('gecikme tazminati');
    }

    return inferred;
};

export const collectTop5MatchedSignals = (results = []) => {
    const signals = results
    .slice(0, 5)
    .flatMap((result) => [
        ...(Array.isArray(result?.contentMatchedSubstantive) ? result.contentMatchedSubstantive : []),
        ...(Array.isArray(result?.contentMatchedFactPattern) ? result.contentMatchedFactPattern : []),
        ...(Array.isArray(result?.contentMatchedQueryCore) ? result.contentMatchedQueryCore : []),
        ...(Array.isArray(result?.contentMatchedQueryTokens) ? result.contentMatchedQueryTokens : []),
        ...(Array.isArray(result?.contentMatchedPhrases) ? result.contentMatchedPhrases : []),
        ...(Array.isArray(result?.contentMatchedEvidence) ? result.contentMatchedEvidence : []),
        ...(Array.isArray(result?.matchedSupportConcepts) ? result.matchedSupportConcepts : []),
        ...(Array.isArray(result?.matchedEvidenceConcepts) ? result.matchedEvidenceConcepts : []),
        ...(Array.isArray(result?.matchedRequiredConcepts) ? result.matchedRequiredConcepts : []),
        ...(Array.isArray(result?.matchedMustConcepts) ? result.matchedMustConcepts : []),
    ])
    .map((value) => String(value || '').trim())
    .filter(Boolean);

    return [
        ...signals,
        ...inferCompositeSignals(signals),
    ];
};

const dedupe = (items = []) => {
    const seen = new Set();
    const values = [];
    for (const item of items) {
        const value = String(item || '').trim();
        if (!value) continue;
        const key = normalizeSignal(value);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        values.push(value);
    }
    return values;
};

const getDocumentId = (result = {}, index = 0) => {
    const value = String(
        result?.documentId
        || result?.id
        || result?.documentUrl
        || result?.sourceUrl
        || result?.url
        || ''
    ).trim();
    return value || `top5-${index + 1}`;
};

const EVIDENCE_FIELDS = [
    'contentMatchedEvidence',
    'matchedEvidenceConcepts',
    'matchedMustConcepts',
    'matchedRequiredConcepts',
    'contentMatchedQueryCore',
    'contentMatchedFactPattern',
    'contentMatchedSubstantive',
    'contentMatchedPhrases',
];

const collectEvidenceSpans = (results = []) => results.slice(0, 5).flatMap((result, index) => {
    const documentId = getDocumentId(result, index);
    const title = String(result?.title || '').trim() || null;
    const text = String(result?.summaryText || result?.ozet || result?.snippet || result?.content || '').trim();

    return EVIDENCE_FIELDS.flatMap((field) => {
        const concepts = dedupe(Array.isArray(result?.[field]) ? result[field] : []);
        return concepts.map((concept) => {
            const normalizedConcept = normalizeSignal(concept);
            const normalizedText = normalizeSignal(text);
            const hasTextSpan = Boolean(normalizedConcept && normalizedText.includes(normalizedConcept));
            return {
                documentId,
                title,
                field,
                concept,
                span: hasTextSpan ? concept : String(text || concept).slice(0, 240),
            };
        });
    });
});

const collectQueryFamilyUsed = (retrievalDiagnostics = {}) => {
    const candidates = [
        retrievalDiagnostics?.searchVariantAttempts,
        retrievalDiagnostics?.queryFamilyUsed,
        retrievalDiagnostics?.queryVariants,
        retrievalDiagnostics?.attemptedQueries,
    ].find((value) => Array.isArray(value) && value.length > 0);

    return (Array.isArray(candidates) ? candidates : [])
        .map((item) => {
            if (typeof item === 'string') return { query: item, mode: null };
            return {
                query: String(item?.query || item?.searchText || item?.phrase || '').trim(),
                mode: item?.mode ? String(item.mode) : (item?.searchVariantMode ? String(item.searchVariantMode) : null),
            };
        })
        .filter((item) => item.query)
        .slice(0, 12);
};

export const buildPartialDiagnostics = ({
    mustConcepts = [],
    mustHits = [],
    results = [],
    retrievalDiagnostics = {},
} = {}) => {
    const hitSet = new Set(dedupe(mustHits).map((item) => normalizeSignal(item)));
    const missingMustConcepts = dedupe(mustConcepts).filter((concept) => !hitSet.has(normalizeSignal(concept)));

    return {
        missingMustConcepts,
        evidenceSpans: collectEvidenceSpans(results),
        top5DocumentIds: results.slice(0, 5).map((result, index) => getDocumentId(result, index)),
        queryFamilyUsed: collectQueryFamilyUsed(retrievalDiagnostics),
    };
};

const safeRatio = (value, total) => total > 0 ? value / total : 0;

const hasUsableResults = (item = {}) =>
    Boolean(item?.checks?.hasResults) || Number(item?.resultCount || 0) > 0;

const isInfraPartial = (item = {}) => {
    const recoveredFromRateLimit = Boolean(item?.checks?.rateLimited) && hasUsableResults(item) && !item?.checks?.bedestenTimeout;
    if (recoveredFromRateLimit) return false;

    return item?.partialKind === 'rate_limited'
        || item?.partialKind === 'dependency_timeout'
        || Boolean(item?.checks?.rateLimited)
        || Boolean(item?.checks?.bedestenTimeout);
};

const countTrailingInfraPartials = (results = []) => {
    let count = 0;
    for (let index = results.length - 1; index >= 0; index -= 1) {
        if (!isInfraPartial(results[index])) break;
        count += 1;
    }
    return count;
};

export const summarizeBenchmarkRunHealth = ({
    results = [],
    totalCases = 0,
    minCompleted = 4,
    maxInfraRate = 0.75,
    maxInfraStreak = 4,
} = {}) => {
    const items = Array.isArray(results) ? results : [];
    const completed = items.length;
    const infraCount = items.filter((item) => isInfraPartial(item)).length;
    const infraRate = safeRatio(infraCount, completed);
    const infraStreak = countTrailingInfraPartials(items);
    const enoughSignal = completed >= Math.max(1, Number(minCompleted || 1));
    const streakExceeded = enoughSignal && infraStreak >= Math.max(1, Number(maxInfraStreak || 1));
    const rateExceeded = enoughSignal && infraRate >= Math.max(0, Number(maxInfraRate || 0));
    const unhealthy = streakExceeded || rateExceeded;
    const complete = totalCases > 0 && completed >= totalCases;

    return {
        status: unhealthy ? 'infra_unhealthy' : 'ok',
        reason: streakExceeded ? 'infra_streak' : (rateExceeded ? 'infra_rate' : null),
        completed,
        totalCases,
        infraCount,
        infraRate,
        infraStreak,
        abortRecommended: unhealthy && !complete,
        finalWriteAllowed: !unhealthy,
    };
};

export const selectBenchmarkScenarios = ({
    dataset = [],
    caseIds = [],
    limit = 0,
} = {}) => {
    const items = Array.isArray(dataset) ? dataset : [];
    const idSet = new Set(
        (Array.isArray(caseIds) ? caseIds : String(caseIds || '').split(','))
            .map((id) => String(id || '').trim())
            .filter(Boolean)
    );
    const filtered = idSet.size > 0
        ? items.filter((item) => idSet.has(String(item?.id || '').trim()))
        : items.slice();
    const numericLimit = Math.max(0, Number(limit || 0));
    return numericLimit > 0 ? filtered.slice(0, numericLimit) : filtered;
};

export const getScenarioInputText = (scenario = {}) =>
    String(scenario?.longText || scenario?.factText || scenario?.query || '').trim();

export const getScenarioSearchQuery = (scenario = {}) =>
    String(scenario?.query || scenario?.searchQuery || '').trim() || getScenarioInputText(scenario);

export const getScenarioApiRawQuery = (scenario = {}) => getScenarioInputText(scenario);

const isExternalSourceCase = (item = {}) => {
    const explicitScope = String(item?.sourceScope || item?.expected?.sourceScope || '').trim().toLowerCase();
    if (explicitScope === 'external' || explicitScope === 'aym') return true;
    const expectedDomain = normalizeSignal(item?.expected?.domain || '');
    return expectedDomain === 'anayasa';
};

const summarizeScope = (items = []) => {
    const total = items.length;
    const passCount = items.filter((item) => item?.status === 'pass').length;
    const partialCount = items.filter((item) => item?.status === 'partial').length;
    const qualityPartialCount = items.filter((item) => item?.status === 'partial' && !isInfraPartial(item)).length;
    const infraPartialCount = items.filter((item) => item?.status === 'partial' && isInfraPartial(item)).length;
    const failCount = items.filter((item) => item?.status === 'fail').length;
    const qualityEvaluated = items.filter((item) => !isInfraPartial(item));
    const qualityEvaluatedTotal = qualityEvaluated.length;
    const zeroResultCount = qualityEvaluated.filter((item) => !item?.checks?.hasResults).length;
    const avgMustHitRate = qualityEvaluatedTotal > 0
        ? qualityEvaluated.reduce((sum, item) => sum + Number(item?.mustHitRate || 0), 0) / qualityEvaluatedTotal
        : 0;

    return {
        total,
        evaluatedTotal: qualityEvaluatedTotal,
        passCount,
        partialCount,
        qualityPartialCount,
        infraPartialCount,
        failCount,
        usableRate: safeRatio(passCount + qualityPartialCount, total),
        passRate: safeRatio(passCount, total),
        avgMustHitRate,
        zeroResultRate: safeRatio(zeroResultCount, qualityEvaluatedTotal),
    };
};

export const buildScopeSummaries = (results = []) => {
    const list = Array.isArray(results) ? results : [];
    const bedesten = list.filter((item) => !isExternalSourceCase(item));
    const external = list.filter((item) => isExternalSourceCase(item));

    return {
        bedesten: summarizeScope(bedesten),
        external: summarizeScope(external),
    };
};
