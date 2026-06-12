const normalizeForLegalMatch = (value = '') =>
    String(value || '')
        .toLocaleLowerCase('tr-TR')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\u0131/g, 'i')
        .replace(/\u00e7/g, 'c')
        .replace(/\u011f/g, 'g')
        .replace(/\u00f6/g, 'o')
        .replace(/\u015f/g, 's')
        .replace(/\u00fc/g, 'u')
        .replace(/[^a-z0-9./|\s-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

const splitAlternatives = (value = '') =>
    normalizeForLegalMatch(value)
        .split('|')
        .map((item) => item.trim())
        .filter(Boolean);

const phraseTokens = (value = '') =>
    normalizeForLegalMatch(value)
        .replace(/[^a-z0-9./\s-]/g, ' ')
        .split(/\s+/)
        .map((item) => item.trim())
        .filter(Boolean);

const containsNormalizedPhrase = (haystack = '', phrase = '') => {
    const normalizedPhrase = normalizeForLegalMatch(phrase);
    if (!normalizedPhrase) return false;
    if (haystack.includes(normalizedPhrase)) return true;

    const tokens = phraseTokens(normalizedPhrase);
    return tokens.length > 1 && tokens.every((token) => haystack.includes(token));
};

const matchConstraint = (haystack = '', value = '') =>
    splitAlternatives(value).some((alternative) => containsNormalizedPhrase(haystack, alternative));

const asList = (values = []) =>
    (Array.isArray(values) ? values : [values])
        .map((value) => String(value || '').trim())
        .filter(Boolean);

const getResultVerificationText = (item = {}) =>
    [
        item.documentText,
        item.fullText,
        item.summaryText,
        item.ozet,
        item.snippet,
        item.selectionReason,
        item.matchReason,
    ]
        .map((value) => String(value || '').trim())
        .filter(Boolean)
        .join(' ');

const getResultId = (item = {}, index = 0) =>
    String(item?.documentId || item?.id || item?.documentUrl || item?.sourceUrl || '').trim()
    || `top-${index + 1}`;

const buildSpan = ({ documentId = '', concept = '', documentText = '', type = '' } = {}) => {
    const normalizedText = normalizeForLegalMatch(documentText);
    const normalizedConcept = normalizeForLegalMatch(concept);
    const rawText = String(documentText || '');
    if (!normalizedConcept) return null;

    const directIndex = normalizedText.indexOf(normalizedConcept);
    if (directIndex < 0) {
        return {
            documentId,
            concept,
            type,
            snippet: rawText.slice(0, 240),
        };
    }

    const rawLower = rawText.toLocaleLowerCase('tr-TR');
    const rawConcept = String(concept || '').toLocaleLowerCase('tr-TR');
    const rawIndex = rawLower.indexOf(rawConcept);
    const start = rawIndex >= 0 ? rawIndex : Math.max(0, directIndex - 40);
    const end = rawIndex >= 0 ? rawIndex + String(concept || '').length : Math.min(rawText.length, directIndex + String(concept || '').length + 40);
    return {
        documentId,
        concept,
        type,
        snippet: rawText.slice(Math.max(0, start - 80), Math.min(rawText.length, end + 80)),
    };
};

const collectSpans = ({ documentId = '', documentText = '', concepts = [], type = '' } = {}) =>
    asList(concepts)
        .filter((concept) => matchConstraint(normalizeForLegalMatch(documentText), concept))
        .map((concept) => buildSpan({ documentId, concept, documentText, type }))
        .filter(Boolean);

export const verifyLegalHolding = ({ documentText = '', strategy = {} } = {}) => {
    const haystack = normalizeForLegalMatch(documentText);
    const mustInclude = asList(strategy.mustInclude);
    const mustExclude = asList(strategy.mustExclude);
    const missingMustInclude = mustInclude.filter((item) => !matchConstraint(haystack, item));
    const excludedHits = mustExclude.filter((item) => matchConstraint(haystack, item));

    return {
        verified: missingMustInclude.length === 0 && excludedHits.length === 0,
        missingMustInclude,
        excludedHits,
    };
};

export const applyStrictVerificationGate = ({ results = [], strategy = {} } = {}) => {
    const items = Array.isArray(results) ? results : [];
    const checked = items.map((item) => {
        const verification = verifyLegalHolding({
            documentText: getResultVerificationText(item),
            strategy,
        });
        const candidateScore = Number(item?.candidateScore ?? item?.relevanceScore ?? 0);
        return {
            ...item,
            candidateScore,
            holdingVerified: verification.verified,
            holdingVerification: verification,
            verifiedHoldingScore: verification.verified ? 100 : 0,
            relevanceScore: verification.verified
                ? Math.max(Number(item?.relevanceScore || 0), 90)
                : Number(item?.relevanceScore || 0),
        };
    });
    const verified = checked.filter((item) => item.holdingVerified);

    return {
        results: verified,
        checked,
        checkedCount: checked.length,
        verifiedCount: verified.length,
        zeroResultReason: verified.length === 0 && checked.length > 0 ? 'strict_gate' : null,
    };
};

export const verifyLegalEvidenceSpans = ({
    results = [],
    mustConcepts = [],
    statutes = [],
    favorabilityConcepts = [],
    forbiddenConcepts = [],
} = {}) => {
    const items = Array.isArray(results) ? results.slice(0, 5) : [];
    const verified = items.map((item, index) => {
        const documentId = getResultId(item, index);
        const documentText = getResultVerificationText(item);
        const haystack = normalizeForLegalMatch(documentText);
        const matchedMustConceptSpans = collectSpans({
            documentId,
            documentText,
            concepts: mustConcepts,
            type: 'must',
        });
        const matchedStatuteSpans = collectSpans({
            documentId,
            documentText,
            concepts: statutes,
            type: 'statute',
        });
        const matchedFavorabilitySpans = collectSpans({
            documentId,
            documentText,
            concepts: favorabilityConcepts,
            type: 'favorability',
        });
        const forbiddenLeakSpans = collectSpans({
            documentId,
            documentText,
            concepts: forbiddenConcepts,
            type: 'forbidden',
        });
        const missingMustConcepts = asList(mustConcepts)
            .filter((concept) => !matchConstraint(haystack, concept));
        const resultDirection = matchedFavorabilitySpans.length > 0
            ? 'favorable'
            : (forbiddenLeakSpans.length > 0 ? 'forbidden_leak' : 'unknown');

        return {
            documentId,
            matchedMustConceptSpans,
            matchedStatuteSpans,
            matchedFavorabilitySpans,
            forbiddenLeakSpans,
            missingMustConcepts,
            resultDirection,
            confidenceReason: [
                matchedMustConceptSpans.length ? `${matchedMustConceptSpans.length} must concept span` : '',
                matchedStatuteSpans.length ? `${matchedStatuteSpans.length} statute span` : '',
                matchedFavorabilitySpans.length ? `${matchedFavorabilitySpans.length} favorability span` : '',
                forbiddenLeakSpans.length ? `${forbiddenLeakSpans.length} forbidden span` : '',
            ].filter(Boolean).join('; ') || 'no evidence span',
        };
    });

    return {
        results: verified,
        allMustCoveredCount: verified.filter((item) => item.missingMustConcepts.length === 0).length,
    };
};

export const __testables = {
    normalizeForLegalMatch,
    containsNormalizedPhrase,
};
