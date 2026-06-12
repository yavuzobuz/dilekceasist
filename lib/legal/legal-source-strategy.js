const ALLOWED_SOURCES = new Set(['all', 'auto', 'yargitay', 'danistay', 'bam', 'anayasa']);

const normalizeSource = (value = 'all') => {
    const normalized = String(value || 'all').trim().toLocaleLowerCase('tr-TR');
    return ALLOWED_SOURCES.has(normalized) ? normalized : 'all';
};

const compactJoin = (values = []) =>
    values
        .map((value) => String(value || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' ')
        .trim();

const uniqueList = (values = [], limit = 12) => {
    const out = [];
    const seen = new Set();
    for (const value of Array.isArray(values) ? values : [values]) {
        const normalized = String(value || '').replace(/\s+/g, ' ').trim();
        if (!normalized) continue;
        const key = normalized.toLocaleLowerCase('tr-TR');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(normalized);
        if (out.length >= limit) break;
    }
    return out;
};

const splitAlternatives = (value = '') =>
    String(value || '')
        .split('|')
        .map((item) => item.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

const firstAlternative = (value = '') => splitAlternatives(value)[0] || String(value || '').trim();

const includesAny = (value = '', terms = []) => {
    const normalized = String(value || '').toLocaleLowerCase('tr-TR');
    return terms.some((term) => normalized.includes(term));
};

const buildTopicClauses = ({ rawText = '', packet = null } = {}) => {
    const normalized = compactJoin([
        rawText,
        packet?.searchSeedText,
        packet?.coreIssue,
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ]).toLocaleLowerCase('tr-TR');
    const clauses = [];

    if (includesAny(normalized, ['uyusturucu', 'uyuşturucu'])) {
        clauses.push('uyusturucu madde ticareti');
    }
    if (includesAny(normalized, ['birden fazla kisi', 'birden fazla kişi'])) {
        clauses.push('birden fazla kisiye');
    }
    if (includesAny(normalized, ['ayni ortam', 'aynı ortam', 'ayni ev', 'aynı ev', 'ayni yerde', 'aynı yerde'])) {
        clauses.push('ayni ortam');
    }

    return uniqueList(clauses, 4);
};

const extractBirimCodesFromCourtHint = (value = '') => {
    const normalized = String(value || '').toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ').trim();
    if (!normalized) return [];

    const yargitay = normalized.match(/(\d{1,2})\.\s*(ceza|hukuk)\s*dairesi/);
    if (yargitay) return [`${yargitay[2] === 'ceza' ? 'C' : 'H'}${Number(yargitay[1])}`];

    const danistay = normalized.match(/(\d{1,2})\.\s*daire/);
    if (danistay) return [`D${Number(danistay[1])}`];

    if (normalized.includes('ceza genel kurulu')) return ['CGK'];
    if (normalized.includes('hukuk genel kurulu')) return ['HGK'];
    if (normalized.includes('vergi dava daireleri kurulu') || normalized === 'vddk') return ['VDDK'];
    return [];
};

const inferTck43HoldingConstraints = ({ rawText = '', packet = null } = {}) => {
    const normalized = compactJoin([
        rawText,
        packet?.searchSeedText,
        packet?.coreIssue,
        packet?.caseType,
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ]).toLocaleLowerCase('tr-TR');

    const hasChainSignal = normalized.includes('zincirleme') || normalized.includes('tck 43') || normalized.includes('43/1');
    const hasSingleActSignal =
        normalized.includes('tek eylem')
        || normalized.includes('tek fiil')
        || normalized.includes('ayni anda')
        || normalized.includes('aynı anda')
        || normalized.includes('kisa aralik')
        || normalized.includes('kısa aralık')
        || normalized.includes('birden fazla kisi')
        || normalized.includes('birden fazla kişi');

    if (!hasChainSignal || !hasSingleActSignal) return [];

    return [
        'TCK 43/1|TCK 43|43/1|43. madde',
        'zincirleme suc|zincirleme suç',
        'tek eylem|tek fiil|ayni anda|aynı anda|kisa aralik|kısa aralık|birden fazla kisi|birden fazla kişi|ayni ortam|aynı ortam',
    ];
};

const buildSearchableQueryClauses = ({
    fields = {},
    resolvedMustInclude = [],
    anyInclude = [],
    context = {},
    packet = null,
} = {}) => {
    const normalizedContext = compactJoin([
        context?.rawText,
        context?.querySeedText,
        packet?.searchSeedText,
        packet?.coreIssue,
        packet?.caseType,
        ...(packet?.requiredConcepts || []),
        ...(packet?.supportConcepts || []),
    ]).toLocaleLowerCase('tr-TR');
    const lawClause = compactJoin([fields.legislationName, fields.article]);
    const codeClause = compactJoin([fields.legislationNo, fields.article]);
    const firstMustClauses = resolvedMustInclude.map(firstAlternative).filter(Boolean);
    const topicClauses = buildTopicClauses({
        rawText: compactJoin([context?.rawText, context?.querySeedText]),
        packet,
    });
    const explicitLawClause = lawClause || codeClause;
    const lawOrConstraint = explicitLawClause || firstMustClauses[0] || '';
    const coreHolding = explicitLawClause
        ? (firstMustClauses[0] || '')
        : (firstMustClauses[1] || firstMustClauses[0] || '');
    const factHolding = explicitLawClause
        ? (firstMustClauses[1] || topicClauses[0] || '')
        : (firstMustClauses[2] || topicClauses[0] || '');
    const shouldAddSingleActClauses =
        /tck\s*43|43\/1|zincirleme|tek eylem|tek fiil|ayni anda|aynı anda|birden fazla kisi|birden fazla kişi|kisa aralik|kısa aralık/.test(normalizedContext);
    const singleActClauses = shouldAddSingleActClauses
        ? [
            compactJoin([lawOrConstraint, coreHolding, 'birden fazla kisiye']),
            compactJoin([lawOrConstraint, coreHolding, 'ayni anda']),
            compactJoin([lawOrConstraint, coreHolding, 'tek eylem']),
        ]
        : [];

    return uniqueList([
        compactJoin([
            lawOrConstraint,
            ...(explicitLawClause ? firstMustClauses.slice(0, 3) : firstMustClauses.slice(1, 3)),
        ]),
        compactJoin([lawOrConstraint, coreHolding, ...topicClauses.slice(0, 1)]),
        compactJoin([lawOrConstraint, coreHolding, factHolding]),
        ...singleActClauses,
        compactJoin([lawOrConstraint, ...firstMustClauses.slice(1, 3)]),
        ...firstMustClauses,
        ...topicClauses,
        ...anyInclude.map(firstAlternative),
    ], 10);
};

export const buildOfficialSearchStrategy = (packet = null, context = {}) => {
    const source = normalizeSource(packet?.preferredSource || context?.source || 'all');
    const fields = packet?.officialFields && typeof packet.officialFields === 'object'
        ? packet.officialFields
        : {};
    const mustInclude = uniqueList([
        ...(fields.mustInclude || []),
        fields.rightOrFreedom,
        fields.interventionClaim,
        fields.decisionOutcome,
    ]);
    const inferredMustInclude = mustInclude.length === 0
        ? inferTck43HoldingConstraints({
            rawText: compactJoin([context?.rawText, context?.querySeedText]),
            packet,
        })
        : [];
    const resolvedMustInclude = uniqueList([...mustInclude, ...inferredMustInclude]);
    const anyInclude = uniqueList(fields.anyInclude || []);
    const mustExclude = uniqueList(fields.mustExclude || []);
    const chamber = '';

    return {
        source,
        birimAdiCandidates: [],
        birimCodes: [],
        chamber,
        esasNo: String(fields.esasNo || '').trim(),
        kararNo: String(fields.kararNo || '').trim(),
        dateFrom: String(fields.dateFrom || '').trim(),
        dateTo: String(fields.dateTo || '').trim(),
        legislationNo: String(fields.legislationNo || '').trim(),
        legislationName: String(fields.legislationName || '').trim(),
        article: String(fields.article || '').trim(),
        mustInclude: resolvedMustInclude,
        anyInclude,
        mustExclude,
        queryClauses: buildSearchableQueryClauses({
            fields,
            resolvedMustInclude,
            anyInclude,
            context,
            packet,
        }),
        strictVerificationRequired: mustInclude.length > 0 || mustExclude.length > 0,
        inferredStrictVerification: inferredMustInclude.length > 0,
    };
};

export const __testables = {
    extractBirimCodesFromCourtHint,
    inferTck43HoldingConstraints,
    buildSearchableQueryClauses,
};
