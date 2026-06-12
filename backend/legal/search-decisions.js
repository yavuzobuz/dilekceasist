import { applyCors, getSafeErrorMessage } from '../../lib/api/cors.js';
import { analyzerOutputToPacket } from '../gemini/document-analyzer.js';
import { normalizeAiLegalSearchPlanWithDiagnostics, generateLegalSearchPlanWithDiagnostics } from '../gemini/legal-search-plan-core.js';
import { searchLegalDecisionsViaMcp } from '../../lib/legal/mcpLegalSearch.js';
import {
    searchLegalDecisionsViaSimpleBedesten,
    supportsSimpleBedestenSearch,
} from '../../lib/legal/simpleBedestenService.js';
import {
    normalizeExplicitLegalSearchPacket,
    resolveLegalSearchContract,
} from '../../lib/legal/legal-search-packet-adapter.js';
import { sanitizeLegalInput } from '../../lib/legal/legal-text-utils.js';
import { multiStrategySearch } from '../../lib/legal/legal-multi-search.js';
import { buildSearchStrategies } from '../../lib/legal/legal-strategy-builder.js';
import {
    buildDeterministicPrecedentEvaluation,
    evaluatePrecedents,
} from '../gemini/legal-precedent-evaluator.js';
import { GEMINI_CREDENTIALS_CONFIGURED } from '../gemini/_shared.js';

const ALLOW_LEGACY_FALLBACK = process.env.LEGAL_SIMPLE_ALLOW_LEGACY_FALLBACK !== '0';
const ALLOW_DOCUMENT_SEMANTIC_FALLBACK = process.env.LEGAL_DOCUMENT_SEMANTIC_FALLBACK_FORCE === '1';
const LEGAL_PRIMARY_BACKEND = String(process.env.LEGAL_PRIMARY_BACKEND || 'simple').trim().toLowerCase() === 'mcp'
    ? 'mcp'
    : 'simple';
const LEGAL_SIMPLE_PROVIDER = 'http';
const LEGAL_EMBEDDING_RERANK_INITIAL_SETTING = String(process.env.LEGAL_EMBEDDING_RERANK_ENABLED || '')
    .trim()
    .toLowerCase();
const LEGAL_DOCUMENT_AI_PLAN_ENABLED = !['0', 'false', 'no', 'off'].includes(
    String(process.env.LEGAL_DOCUMENT_AI_PLAN_ENABLED || '1').trim().toLowerCase()
);

const normalizePacketText = (value = '', maxLength = 240) =>
    sanitizeLegalInput(String(value || '').replace(/\s+/g, ' ').trim()).text.slice(0, maxLength).trim();

const buildPacketFallbackText = (packet = null) => {
    if (!packet) return '';

    const directSearchSeedText = normalizePacketText(packet.searchSeedText, 240);
    if (directSearchSeedText) return directSearchSeedText;

    const directVariantQuery = normalizePacketText(packet.searchVariants?.[0]?.query, 220);
    if (directVariantQuery) return directVariantQuery;

    return [
        packet.coreIssue,
        packet.caseType,
        packet.officialFields?.legislationName,
        packet.officialFields?.article,
        ...(Array.isArray(packet.officialFields?.mustInclude) ? packet.officialFields.mustInclude.slice(0, 4) : []),
        ...(Array.isArray(packet.officialFields?.anyInclude) ? packet.officialFields.anyInclude.slice(0, 2) : []),
        ...(Array.isArray(packet.requiredConcepts) ? packet.requiredConcepts.slice(0, 4) : []),
        ...(Array.isArray(packet.supportConcepts) ? packet.supportConcepts.slice(0, 2) : []),
    ]
        .map((value) => normalizePacketText(value, 240))
        .filter(Boolean)
        .join(' ')
        .trim();
};

const normalizeApiResultShape = (result = {}) => {
    const resolvedBirimAdi = String(
        result?.birimAdi
        || result?.daire
        || result?.birim
        || result?.chamber
        || ''
    ).trim();
    const resolvedKararTarihi = String(
        result?.kararTarihi
        || result?.kararTarihiStr
        || result?.tarih
        || ''
    ).trim();
    const resolvedDocumentId = String(result?.documentId || result?.id || '').trim();
    const resolvedSourceUrl = String(
        result?.sourceUrl
        || result?.documentUrl
        || (resolvedDocumentId ? `https://mevzuat.adalet.gov.tr/ictihat/${resolvedDocumentId}` : '')
    ).trim();
    const numericMergedScore = Number(result?.contentMergedScore);
    const fallbackMergedScore = Number(result?.__mergedScore01);
    const numericEmbeddingScore = Number(result?.contentEmbeddingScore);

    return {
        ...result,
        birimAdi: resolvedBirimAdi || undefined,
        daire: String(result?.daire || resolvedBirimAdi || '').trim() || undefined,
        kararTarihi: resolvedKararTarihi || undefined,
        tarih: String(result?.tarih || resolvedKararTarihi || '').trim() || undefined,
        contentMergedScore: Number.isFinite(numericMergedScore)
            ? numericMergedScore
            : (Number.isFinite(fallbackMergedScore) ? fallbackMergedScore : undefined),
        contentEmbeddingScore: Number.isFinite(numericEmbeddingScore) ? numericEmbeddingScore : undefined,
        sourceUrl: resolvedSourceUrl || undefined,
    };
};

const normalizeApiResults = (results = []) =>
    Array.isArray(results) ? results.map((result) => normalizeApiResultShape(result)) : [];

const normalizeRetrievalDiagnostics = (diagnostics = {}, resultCount = 0) => ({
    ...diagnostics,
    agentDomain: diagnostics?.agentDomain || diagnostics?.primaryDomain || diagnostics?.packetPrimaryDomain || null,
    embeddingQuery: typeof diagnostics?.embeddingQuery === 'string' && diagnostics.embeddingQuery.trim()
        ? diagnostics.embeddingQuery.trim()
        : null,
    selectedBirimAdi: diagnostics?.selectedBirimAdi || diagnostics?.firstSuccessfulBirimAdi || null,
    totalCandidates: Number.isFinite(Number(diagnostics?.totalCandidates))
        ? Number(diagnostics.totalCandidates)
        : resultCount,
});

const resolveDocumentAnalyzerResult = (body = null) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;

    const candidate = body.documentAnalyzerResult || body.analyzerResult || body.documentAnalysis || null;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    return candidate;
};

const mergeRequestPackets = ({
    analyzerPacket = null,
    explicitPacket = null,
} = {}) => {
    const normalizedAnalyzerPacket = normalizeExplicitLegalSearchPacket(analyzerPacket);
    const normalizedExplicitPacket = normalizeExplicitLegalSearchPacket(explicitPacket);

    if (!normalizedAnalyzerPacket) return normalizedExplicitPacket;
    if (!normalizedExplicitPacket) return normalizedAnalyzerPacket;

    return normalizeExplicitLegalSearchPacket({
        primaryDomain: normalizedExplicitPacket.primaryDomain || normalizedAnalyzerPacket.primaryDomain,
        caseType: normalizedExplicitPacket.caseType || normalizedAnalyzerPacket.caseType,
        coreIssue: normalizedExplicitPacket.coreIssue || normalizedAnalyzerPacket.coreIssue,
        requiredConcepts: (normalizedExplicitPacket.requiredConcepts || []).length > 0
            ? normalizedExplicitPacket.requiredConcepts
            : normalizedAnalyzerPacket.requiredConcepts,
        supportConcepts: (normalizedExplicitPacket.supportConcepts || []).length > 0
            ? normalizedExplicitPacket.supportConcepts
            : normalizedAnalyzerPacket.supportConcepts,
        evidenceConcepts: (normalizedExplicitPacket.evidenceConcepts || []).length > 0
            ? normalizedExplicitPacket.evidenceConcepts
            : normalizedAnalyzerPacket.evidenceConcepts,
        negativeConcepts: (normalizedExplicitPacket.negativeConcepts || []).length > 0
            ? normalizedExplicitPacket.negativeConcepts
            : normalizedAnalyzerPacket.negativeConcepts,
        preferredSource: normalizedExplicitPacket.preferredSource || normalizedAnalyzerPacket.preferredSource,
        preferredBirimCodes: (normalizedExplicitPacket.preferredBirimCodes || []).length > 0
            ? normalizedExplicitPacket.preferredBirimCodes
            : normalizedAnalyzerPacket.preferredBirimCodes,
        searchSeedText: normalizedExplicitPacket.searchSeedText || normalizedAnalyzerPacket.searchSeedText,
        searchVariants: (normalizedExplicitPacket.searchVariants || []).length > 0
            ? normalizedExplicitPacket.searchVariants
            : normalizedAnalyzerPacket.searchVariants,
        fallbackToNext: normalizedExplicitPacket.fallbackToNext !== undefined
            ? normalizedExplicitPacket.fallbackToNext
            : normalizedAnalyzerPacket.fallbackToNext,
        queryMode: normalizedExplicitPacket.queryMode || normalizedAnalyzerPacket.queryMode,
        officialFields: normalizedExplicitPacket.officialFields || normalizedAnalyzerPacket.officialFields,
    });
};

const buildLegacyRetrievalDiagnostics = ({
    legacyPayload = {},
    simplePayload = null,
    fallbackReason = 'legacy_requested',
} = {}) => {
    const base = legacyPayload?.retrievalDiagnostics && typeof legacyPayload.retrievalDiagnostics === 'object'
        ? legacyPayload.retrievalDiagnostics
        : {};
    const queryVariants = Array.isArray(simplePayload?.retrievalDiagnostics?.queryVariants)
        ? simplePayload.retrievalDiagnostics.queryVariants
        : [];
    const targetSources = Array.isArray(base?.targetSources) && base.targetSources.length > 0
        ? base.targetSources
        : (Array.isArray(simplePayload?.retrievalDiagnostics?.targetSources)
            ? simplePayload.retrievalDiagnostics.targetSources
            : []);
    const resultCount = Array.isArray(legacyPayload?.results) ? legacyPayload.results.length : 0;
    const simpleQualityScore = Number(simplePayload?.retrievalDiagnostics?.simpleQualityScore);
    const qualityWarnings = Array.isArray(simplePayload?.retrievalDiagnostics?.qualityWarnings)
        ? simplePayload.retrievalDiagnostics.qualityWarnings
        : [];
    const acceptedTopResultDaireler = Array.isArray(base?.acceptedTopResultDaireler) && base.acceptedTopResultDaireler.length > 0
        ? base.acceptedTopResultDaireler
        : (Array.isArray(simplePayload?.retrievalDiagnostics?.acceptedTopResultDaireler)
            ? simplePayload.retrievalDiagnostics.acceptedTopResultDaireler
            : []);
    const packetDiagnostics = simplePayload?.retrievalDiagnostics?.packetApplied
        ? {
            packetApplied: true,
            packetPrimaryDomain: simplePayload?.retrievalDiagnostics?.packetPrimaryDomain || null,
            packetCaseType: simplePayload?.retrievalDiagnostics?.packetCaseType || null,
            packetRequiredConceptCount: Number(simplePayload?.retrievalDiagnostics?.packetRequiredConceptCount) || 0,
        }
        : {};

    return {
        ...base,
        backendMode: 'legacy_mcp',
        queryVariants,
        fallbackUsed: true,
        fallbackReason,
        upstream: 'legacy_mcp',
        targetSources,
        primaryDomain: base?.primaryDomain || simplePayload?.retrievalDiagnostics?.primaryDomain || undefined,
        selectedBirimAdi: base?.selectedBirimAdi || simplePayload?.retrievalDiagnostics?.selectedBirimAdi || undefined,
        acceptedTopResultDaireler,
        finalMatchedCount: Number.isFinite(Number(base?.finalMatchedCount))
            ? Number(base.finalMatchedCount)
            : resultCount,
        simpleQualityScore: Number.isFinite(simpleQualityScore) ? simpleQualityScore : undefined,
        qualityWarnings,
        ...packetDiagnostics,
        zeroResultReason: typeof base?.zeroResultReason === 'string'
            ? base.zeroResultReason
            : (resultCount === 0 ? 'no_candidates' : null),
    };
};

const buildSimpleResponsePayload = ({
    payload = {},
    searchMode = 'auto',
    planDiagnostics = undefined,
    fallbackUsed = false,
    fallbackReason = null,
    userRole = '',
    caseContext = '',
} = {}) => {
    const results = normalizeApiResults(payload?.results || []);
    const inheritedFallbackReason = payload?.retrievalDiagnostics?.fallbackReason || null;
    const resolvedFallbackReason = fallbackReason || inheritedFallbackReason || null;
    const inheritedZeroResultReason = payload?.retrievalDiagnostics?.zeroResultReason || null;
    const sourceCoverageStatus = payload?.retrievalDiagnostics?.sourceCoverageStatus
        || (resolvedFallbackReason === 'unsupported_source'
            ? 'unsupported'
            : (String(resolvedFallbackReason || '').includes('429')
                ? 'rate_limited'
                : (inheritedZeroResultReason === 'no_candidates'
                    ? 'no_candidates'
                    : (resolvedFallbackReason ? 'dependency_error' : undefined))));
    const retrievalDiagnostics = normalizeRetrievalDiagnostics({
        ...(payload?.retrievalDiagnostics || {}),
        backendMode: 'simple_bedesten',
        fallbackUsed,
        fallbackReason: resolvedFallbackReason,
        upstream: 'bedesten',
        sourceCoverageStatus,
    }, results.length);

    const deterministicEvaluation = payload?.evaluationGroups
        ? null
        : buildDeterministicPrecedentEvaluation({
            decisions: results,
            caseContext,
            userRole,
            topN: results.length,
        });

    return {
        ...payload,
        results: deterministicEvaluation?.evaluated || results,
        evaluationGroups: payload?.evaluationGroups || deterministicEvaluation?.groups,
        searchMode,
        retrievalDiagnostics,
        diagnostics: retrievalDiagnostics,
        planDiagnostics,
    };
};

const buildMcpPrimaryResponsePayload = ({
    payload = {},
    fallbackUsed = false,
    fallbackReason = null,
    planDiagnostics = undefined,
    searchMode = 'auto',
} = {}) => {
    const base = payload?.retrievalDiagnostics && typeof payload.retrievalDiagnostics === 'object'
        ? payload.retrievalDiagnostics
        : {};
    const results = normalizeApiResults(payload?.results || []);
    const retrievalDiagnostics = normalizeRetrievalDiagnostics({
        ...base,
        backendMode: 'mcp_primary',
        fallbackUsed,
        fallbackReason,
        upstream: 'mcp',
        finalMatchedCount: Number.isFinite(Number(base?.finalMatchedCount))
            ? Number(base.finalMatchedCount)
            : results.length,
        zeroResultReason: typeof base?.zeroResultReason === 'string'
            ? base.zeroResultReason
            : (results.length === 0 ? 'no_candidates' : null),
    }, results.length);

    return {
        ...payload,
        results,
        searchMode,
        retrievalDiagnostics,
        diagnostics: retrievalDiagnostics,
        planDiagnostics: planDiagnostics || payload?.planDiagnostics || undefined,
    };
};

const shouldFallbackForLowQuality = (payload = null) => {
    const resultCount = Array.isArray(payload?.results) ? payload.results.length : 0;
    if (resultCount === 0) return false;
    if (!payload?.retrievalDiagnostics?.contentRerankApplied) return false;

    const qualityScore = Number(payload?.retrievalDiagnostics?.simpleQualityScore);
    return Number.isFinite(qualityScore) && qualityScore < 80;
};

const hasPayloadResults = (payload = null) =>
    Array.isArray(payload?.results) && payload.results.length > 0;

const shouldAttemptDocumentSemanticFallback = ({
    payload = null,
    aiSearchPlan = null,
    source = 'all',
    rawQuery = '',
} = {}) => {
    if (!ALLOW_DOCUMENT_SEMANTIC_FALLBACK) return false;

    const normalizedSource = String(source || 'all').trim().toLowerCase() || 'all';
    if (!['all', 'yargitay', 'danistay'].includes(normalizedSource)) return false;

    const queryMode = String(aiSearchPlan?.queryMode || '').trim().toLowerCase();
    const isLongSemanticMode = ['long_fact', 'case_file', 'document_style'].includes(queryMode);
    const isLongRawText = String(rawQuery || '').trim().length >= 180;
    if (!isLongSemanticMode && !isLongRawText) return false;

    return !hasPayloadResults(payload) || shouldFallbackForLowQuality(payload);
};

const shouldStopFallbackAfterStrictGate = (payload = null) =>
    payload?.retrievalDiagnostics?.strictVerificationApplied === true
    && payload?.retrievalDiagnostics?.zeroResultReason === 'strict_gate';

const shouldReturnCliResponseDirectly = () => false;

const isAbortLikeError = (error = null, abortSignal = null, req = null) =>
    error?.code === 'REQUEST_ABORTED'
    || abortSignal?.aborted
    || req?.aborted;

const buildLegacyResponsePayload = ({
    payload = {},
    simplePayload = null,
    fallbackReason = 'legacy_requested',
    planDiagnostics = undefined,
    searchMode = 'auto',
} = {}) => {
    const retrievalDiagnostics = buildLegacyRetrievalDiagnostics({
        legacyPayload: payload,
        simplePayload,
        fallbackReason,
    });
    const results = normalizeApiResults(payload?.results || []);
    const normalizedRetrievalDiagnostics = normalizeRetrievalDiagnostics(retrievalDiagnostics, results.length);

    return {
        ...payload,
        results,
        searchMode,
        retrievalDiagnostics: normalizedRetrievalDiagnostics,
        diagnostics: normalizedRetrievalDiagnostics,
        planDiagnostics: planDiagnostics || payload?.planDiagnostics || undefined,
    };
};

export const resolveLegalSearchGlobalTimeoutMs = () => {
    const configured = Number(process.env.LEGAL_SEARCH_GLOBAL_TIMEOUT_MS || 0);
    const maxTimeoutMs = process.env.VERCEL || process.env.NOW_REGION ? 55_000 : 600_000;
    if (Number.isFinite(configured) && configured > 0) {
        return Math.max(5000, Math.min(maxTimeoutMs, configured));
    }
    return 55000;
};

const hasLocalEmbeddingProvider = () =>
    String(process.env.LEGAL_EMBEDDING_PROVIDER || process.env.EMBEDDING_PROVIDER || '')
        .trim()
        .toLowerCase() === 'local';

const isEnabledEnvValue = (value = '') => ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
const isDisabledEnvValue = (value = '') => ['0', 'false', 'no', 'off'].includes(String(value || '').trim().toLowerCase());

export const resolveEmbeddingRerankEnabledForRequest = ({
    rawQuery = '',
    hasDocumentDrivenPacket = false,
    normalizedSearchMode = 'auto',
} = {}) => {
    const currentSetting = String(process.env.LEGAL_EMBEDDING_RERANK_ENABLED || '')
        .trim()
        .toLowerCase();
    if (isEnabledEnvValue(currentSetting)) return true;
    if (isDisabledEnvValue(currentSetting) && isDisabledEnvValue(LEGAL_EMBEDDING_RERANK_INITIAL_SETTING)) return false;

    const normalizedRawQuery = String(rawQuery || '').replace(/\s+/g, ' ').trim();
    const tokenCount = normalizedRawQuery.split(/\s+/).filter(Boolean).length;
    const isLongFactSearch = normalizedRawQuery.length >= 900 || tokenCount >= 140 || hasDocumentDrivenPacket;
    const canEmbed = GEMINI_CREDENTIALS_CONFIGURED || hasLocalEmbeddingProvider();
    return canEmbed && isLongFactSearch && String(normalizedSearchMode || '').trim().toLowerCase() !== 'basic';
};

export default async function handler(req, res) {
    if (!applyCors(req, res, {
        methods: 'POST, OPTIONS',
        headers: 'Content-Type, Authorization, x-api-key',
    })) {
        return res.status(403).json({ error: 'CORS: Origin not allowed' });
    }

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const requestAbortController = new AbortController();
    const abortRequest = () => {
        if (!requestAbortController.signal.aborted) {
            requestAbortController.abort();
        }
    };

    // Global safety timeout: default stays below Vercel's 60s limit; local benchmark can opt into longer waits.
    const GLOBAL_TIMEOUT_MS = resolveLegalSearchGlobalTimeoutMs();
    let globalTimedOut = false;
    const globalTimer = setTimeout(() => {
        globalTimedOut = true;
        abortRequest();
        console.warn(`[LEGAL_SEARCH] Global ${GLOBAL_TIMEOUT_MS}ms safety timeout triggered`);
        if (!res.headersSent) {
            return res.status(200).json({
                results: [],
                searchMode: 'auto',
                retrievalDiagnostics: {
                    backendMode: 'timeout_safety',
                    fallbackUsed: false,
                    fallbackReason: `global_timeout_${GLOBAL_TIMEOUT_MS}ms`,
                    upstream: 'none',
                    zeroResultReason: 'global_timeout',
                },
                diagnostics: { globalTimeout: true },
            });
        }
    }, GLOBAL_TIMEOUT_MS);

    req?.once?.('aborted', abortRequest);
    res?.once?.('close', () => {
        if (!res.writableEnded) {
            abortRequest();
        }
    });

    try {
        const source = String(req?.body?.source || 'all').trim().toLowerCase();
        const agenticSignalsEnabled = String(process.env.LEGAL_AGENTIC_SIGNALS_ENABLED || '').trim() === 'true';
        if (!agenticSignalsEnabled) {
            process.env.LEGAL_AGENT_PIPELINE = '0';
        }
        const analyzerResult = resolveDocumentAnalyzerResult(req?.body);
        const analyzerPacket = analyzerOutputToPacket(analyzerResult);
        const legalSearchPacket = mergeRequestPackets({
            analyzerPacket,
            explicitPacket: req?.body?.legalSearchPacket,
        });
        const packetFallbackText = buildPacketFallbackText(legalSearchPacket);
        const keyword = sanitizeLegalInput(req?.body?.keyword || '').text;
        const rawQuery = sanitizeLegalInput(req?.body?.rawQuery || packetFallbackText || keyword || '').text;
        const rawText = [keyword, rawQuery].filter(Boolean).join(' ').trim() || rawQuery;
        const normalizedRawTextForMode = String(rawQuery || '').replace(/\s+/g, ' ').trim();
        const rawQueryTokenCount = normalizedRawTextForMode.split(/\s+/).filter(Boolean).length;
        const filters = req?.body?.filters && typeof req.body.filters === 'object' ? req.body.filters : {};
        const requestedSearchMode = req?.body?.searchMode ?? req?.body?.mode ?? 'auto';
        const normalizedSearchMode = String(requestedSearchMode || 'auto').trim().toLowerCase() === 'pro'
            ? 'pro'
            : 'auto';
        const simpleResponseContext = {
            userRole: req?.body?.userRole || '',
            caseContext: rawQuery,
        };
        const explicitPacketQueryMode = String(req?.body?.legalSearchPacket?.queryMode || '')
            .trim()
            .toLowerCase();
        const explicitDocumentQueryMode = ['long_fact', 'case_file', 'document_style'].includes(explicitPacketQueryMode);
        const hasLongRawQuery = normalizedSearchMode === 'pro'
            && (normalizedRawTextForMode.length >= 700 || rawQueryTokenCount >= 110);
        const hasDocumentDrivenPacket = Boolean(analyzerResult || legalSearchPacket || explicitDocumentQueryMode || hasLongRawQuery);
        const embeddingRerankEnabled = resolveEmbeddingRerankEnabledForRequest({
            rawQuery,
            hasDocumentDrivenPacket,
            normalizedSearchMode,
        });
        process.env.LEGAL_EMBEDDING_RERANK_ENABLED = embeddingRerankEnabled ? 'true' : 'false';
        const forceHybridRetrieval = String(req?.body?.retrievalMode || '').trim().toLowerCase() === 'hybrid'
            || String(req?.body?.hybridMode || '').trim().toLowerCase() === 'hybrid'
            || hasDocumentDrivenPacket
            || (normalizedSearchMode === 'pro' && !hasDocumentDrivenPacket);

        console.info(
            `[LEGAL_SEARCH] API start source=${source}, mode=${normalizedSearchMode}, provider=${LEGAL_SIMPLE_PROVIDER}, inputChars=${rawQuery.length}, inputPreview="${rawQuery.slice(0, 120)}"`
        );

        if (!rawQuery) {
            return res.status(400).json({ error: 'rawQuery veya keyword gereklidir.' });
        }

        const shouldGenerateDocumentAiPlan = LEGAL_DOCUMENT_AI_PLAN_ENABLED
            && normalizedSearchMode === 'pro'
            && hasDocumentDrivenPacket
            && rawQuery
            && rawQuery.length > 100;
        const shouldGenerateLegacyProAiPlan = agenticSignalsEnabled
            && normalizedSearchMode === 'pro'
            && !forceHybridRetrieval
            && !legalSearchPacket
            && rawQuery
            && rawQuery.length > 100;

        let normalizedProvidedPlan = null;
        if (req?.body?.aiSearchPlan && typeof req.body.aiSearchPlan === 'object') {
            normalizedProvidedPlan = normalizeAiLegalSearchPlanWithDiagnostics(req.body.aiSearchPlan, source);
        } else if (shouldGenerateDocumentAiPlan || shouldGenerateLegacyProAiPlan) {
            try {
                const generatedPlan = await generateLegalSearchPlanWithDiagnostics({
                    rawText: rawQuery,
                    preferredSource: source,
                    userRole: req?.body?.userRole || '',
                });
                if (generatedPlan && generatedPlan.plan) {
                    normalizedProvidedPlan = {
                        plan: generatedPlan.plan,
                        planDiagnostics: generatedPlan.diagnostics,
                    };
                    const planReason = shouldGenerateDocumentAiPlan ? 'document-driven search' : 'pro search mode';
                    console.info(`[LEGAL_SEARCH] Auto-generated AI plan for ${planReason} (rawQuery: ${rawQuery.slice(0, 50)})`);
                }
            } catch (planError) {
                console.warn('[LEGAL_SEARCH] Failed to auto-generate AI plan:', planError?.message || planError);
            }
        }
        const resolvedContract = resolveLegalSearchContract({
            rawText,
            preferredSource: source,
            explicitPacket: legalSearchPacket,
            aiSearchPlan: normalizedProvidedPlan?.plan || null,
            preferAiPlan: Boolean(normalizedProvidedPlan?.plan && hasDocumentDrivenPacket),
        });
        const resolvedLegalSearchPacket = resolvedContract.legalSearchPacket;
        const resolvedAiSearchPlan = resolvedContract.aiSearchPlan;
        const packetPreferredSource = String(resolvedLegalSearchPacket?.preferredSource || '').trim().toLowerCase();
        const analyzerPreferredSource = String(
            analyzerPacket?.preferredSource
            || analyzerPacket?.source
            || ''
        ).trim().toLowerCase();
        const requestedSource = String(source || 'all').trim().toLowerCase() || 'all';
        const shouldHonorPacketPreferredSource =
            requestedSource === 'all'
            && packetPreferredSource
            && !['all', 'auto'].includes(packetPreferredSource)
            && (
                packetPreferredSource !== 'yargitay'
                || Boolean(analyzerResult)
                || analyzerPreferredSource === 'yargitay'
            );
        const effectiveSource = shouldHonorPacketPreferredSource
            ? packetPreferredSource
            : requestedSource;

        if (LEGAL_PRIMARY_BACKEND === 'mcp') {
            const simpleSupportedInMcpMode = supportsSimpleBedestenSearch({ source: effectiveSource, filters });
            const simpleFirstInMcpMode = simpleSupportedInMcpMode && forceHybridRetrieval;
            let simplePayloadFromMcpMode = null;

            if (simpleFirstInMcpMode) {
                try {
                    simplePayloadFromMcpMode = await searchLegalDecisionsViaSimpleBedesten({
                        source: effectiveSource,
                        keyword,
                        rawQuery,
                        filters,
                        searchMode: normalizedSearchMode,
                        legalSearchPacket: resolvedLegalSearchPacket,
                        hybridFastMode: forceHybridRetrieval,
                        abortSignal: requestAbortController.signal,
                        provider: LEGAL_SIMPLE_PROVIDER,
                        userRole: req?.body?.userRole || '',
                    });

                    if (requestAbortController.signal.aborted) {
                        return;
                    }

                    if (hasPayloadResults(simplePayloadFromMcpMode) && !shouldFallbackForLowQuality(simplePayloadFromMcpMode)) {
                        return res.status(200).json(buildSimpleResponsePayload({
                            payload: simplePayloadFromMcpMode,
                            searchMode: normalizedSearchMode,
                            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                            ...simpleResponseContext,
                        }));
                    }
                    if (shouldStopFallbackAfterStrictGate(simplePayloadFromMcpMode)) {
                        return res.status(200).json(buildSimpleResponsePayload({
                            payload: simplePayloadFromMcpMode,
                            searchMode: normalizedSearchMode,
                            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                            ...simpleResponseContext,
                        }));
                    }
                } catch (error) {
                    if (isAbortLikeError(error, requestAbortController.signal, req)) {
                        throw error;
                    }
                    console.warn('[MCP Primary] simple-first search failed:', error?.message || error);
                }
            }

            const mcpPayload = await searchLegalDecisionsViaMcp({
                source: effectiveSource,
                keyword,
                rawQuery,
                filters,
                aiSearchPlan: resolvedAiSearchPlan,
                abortSignal: requestAbortController.signal,
                userRole: req?.body?.userRole || '',
            });

            if (requestAbortController.signal.aborted) {
                return;
            }

            if ((mcpPayload?.results || []).length > 0) {
                return res.status(200).json(buildMcpPrimaryResponsePayload({
                    payload: mcpPayload,
                    fallbackUsed: hasPayloadResults(simplePayloadFromMcpMode),
                    fallbackReason: hasPayloadResults(simplePayloadFromMcpMode) ? 'simple_quality_gate_low' : null,
                    searchMode: normalizedSearchMode,
                    planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                }));
            }
            if (shouldStopFallbackAfterStrictGate(mcpPayload)) {
                return res.status(200).json(buildMcpPrimaryResponsePayload({
                    payload: mcpPayload,
                    fallbackUsed: false,
                    fallbackReason: null,
                    searchMode: normalizedSearchMode,
                    planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                }));
            }

            if (!simpleSupportedInMcpMode) {
                return res.status(200).json(buildMcpPrimaryResponsePayload({
                    payload: mcpPayload,
                    fallbackUsed: false,
                    fallbackReason: null,
                    searchMode: normalizedSearchMode,
                    planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                }));
            }

            if (!simpleFirstInMcpMode) {
                try {
                    const simplePayloadFromMcpFallback = await searchLegalDecisionsViaSimpleBedesten({
                        source: effectiveSource,
                        keyword,
                        rawQuery,
                        filters,
                        searchMode: normalizedSearchMode,
                        legalSearchPacket: resolvedLegalSearchPacket,
                        hybridFastMode: forceHybridRetrieval,
                        abortSignal: requestAbortController.signal,
                        provider: LEGAL_SIMPLE_PROVIDER,
                        userRole: req?.body?.userRole || '',
                    });

                    if (requestAbortController.signal.aborted) {
                        return;
                    }

                    if ((simplePayloadFromMcpFallback?.results || []).length > 0 && !shouldFallbackForLowQuality(simplePayloadFromMcpFallback)) {
                        return res.status(200).json(buildSimpleResponsePayload({
                            payload: simplePayloadFromMcpFallback,
                            searchMode: normalizedSearchMode,
                            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                            fallbackUsed: true,
                            fallbackReason: 'mcp_primary_no_results',
                            ...simpleResponseContext,
                        }));
                    }
                    if (shouldStopFallbackAfterStrictGate(simplePayloadFromMcpFallback)) {
                        return res.status(200).json(buildSimpleResponsePayload({
                            payload: simplePayloadFromMcpFallback,
                            searchMode: normalizedSearchMode,
                            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                            fallbackUsed: true,
                            fallbackReason: 'mcp_primary_no_results',
                            ...simpleResponseContext,
                        }));
                    }
                } catch (error) {
                    if (isAbortLikeError(error, requestAbortController.signal, req)) {
                        throw error;
                    }
                    console.warn('[MCP Primary] simple fallback failed:', error?.message || error);
                }
            } else if (hasPayloadResults(simplePayloadFromMcpMode)) {
                return res.status(200).json(buildSimpleResponsePayload({
                    payload: simplePayloadFromMcpMode,
                    searchMode: normalizedSearchMode,
                    planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                    fallbackUsed: true,
                    fallbackReason: 'simple_quality_gate_low_mcp_no_results',
                    ...simpleResponseContext,
                }));
            }

            return res.status(200).json(buildMcpPrimaryResponsePayload({
                payload: mcpPayload,
                searchMode: normalizedSearchMode,
                planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
            }));
        }

        const simpleSupported = supportsSimpleBedestenSearch({ source: effectiveSource, filters });
        let simplePayload = null;
        let fallbackReason = simpleSupported ? 'simple_no_results' : 'unsupported_source';

        if (simpleSupported) {
            const isLongQuery = rawQuery.length > 100;
            if (isLongQuery && !forceHybridRetrieval) {
                try {
                    console.log(`[LEGAL_SEARCH] Multi-Strategy path activated (rawQuery.length=${rawQuery.length}, mode=${normalizedSearchMode})`);
                    const strategies = await buildSearchStrategies({
                        rawText: rawQuery,
                        preferredSource: effectiveSource,
                        forceAiStrategy: true,
                    });

                    if (strategies && strategies.length > 0) {
                        const multiResult = await multiStrategySearch({
                            strategies,
                            rawQuery,
                            limit: 10,
                            source: effectiveSource,
                            skipEnrichment: false,
                        });

                        if (requestAbortController.signal.aborted) {
                            return;
                        }

                        if ((multiResult?.results || []).length > 0) {
                            console.log(`[LEGAL_SEARCH] Multi-Strategy returned ${multiResult.results.length} results`);
                            
                            // Değerlendirme (Faz 4)
                            const evaluationResult = await evaluatePrecedents({
                                decisions: multiResult.results,
                                caseContext: rawQuery,
                                userRole: req?.body?.userRole || 'notr',
                                topN: 10
                            });

                            return res.status(200).json(buildSimpleResponsePayload({
                                payload: {
                                    ...multiResult,
                                    results: evaluationResult.evaluated, // Değerlendirilmiş sonuçlar
                                    evaluationGroups: evaluationResult.groups, // Gruplandırılmış sonuçlar
                                    retrievalDiagnostics: {
                                        ...(multiResult?.retrievalDiagnostics || {}),
                                        backendMode: 'multi_strategy',
                                        strategyCount: strategies.length,
                                        evaluationMetrics: evaluationResult._metadata,
                                        ...(multiResult?._metadata || {}),
                                    },
                                },
                                searchMode: normalizedSearchMode,
                                planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                                ...simpleResponseContext,
                            }));
                        }
                        console.log('[LEGAL_SEARCH] Multi-Strategy returned 0 results, falling back to single query.');
                    }
                } catch (multiError) {
                    if (isAbortLikeError(multiError, requestAbortController.signal, req)) {
                        throw multiError;
                    }
                    console.warn('[LEGAL_SEARCH] Multi-Strategy failed, falling back to single query:', multiError?.message || multiError);
                }
            } else if (isLongQuery && forceHybridRetrieval) {
                console.log('[LEGAL_SEARCH] Multi-Strategy skipped for document-driven hybrid retrieval');
            }

            try {
                simplePayload = await searchLegalDecisionsViaSimpleBedesten({
                    source: effectiveSource,
                    keyword,
                    rawQuery,
                    filters,
                    searchMode: normalizedSearchMode,
                    legalSearchPacket: resolvedLegalSearchPacket,
                    hybridFastMode: forceHybridRetrieval,
                    abortSignal: requestAbortController.signal,
                    provider: LEGAL_SIMPLE_PROVIDER,
                    userRole: req?.body?.userRole || '',
                });

                if (requestAbortController.signal.aborted) {
                    return;
                }

                if ((simplePayload?.results || []).length > 0) {
                    if (!shouldFallbackForLowQuality(simplePayload)) {
                        return res.status(200).json(buildSimpleResponsePayload({
                            payload: simplePayload,
                            searchMode: normalizedSearchMode,
                            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                            ...simpleResponseContext,
                        }));
                    }

                    const shouldTryDocumentSemanticFallback = hasDocumentDrivenPacket && shouldAttemptDocumentSemanticFallback({
                        payload: simplePayload,
                        aiSearchPlan: resolvedAiSearchPlan,
                        source: effectiveSource,
                        rawQuery,
                    });

                    if (hasDocumentDrivenPacket && !shouldTryDocumentSemanticFallback) {
                        return res.status(200).json(buildSimpleResponsePayload({
                            payload: simplePayload,
                            searchMode: normalizedSearchMode,
                            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                            fallbackUsed: false,
                            fallbackReason: 'quality_gate_low_packet_best_effort',
                            ...simpleResponseContext,
                        }));
                    }

                    fallbackReason = 'quality_gate_low';
                }
                if (shouldStopFallbackAfterStrictGate(simplePayload)) {
                    return res.status(200).json(buildSimpleResponsePayload({
                        payload: simplePayload,
                        searchMode: normalizedSearchMode,
                        planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                        ...simpleResponseContext,
                    }));
                }
                const shouldTryEmptyDocumentSemanticFallback = hasDocumentDrivenPacket && simplePayload && shouldAttemptDocumentSemanticFallback({
                    payload: simplePayload,
                    aiSearchPlan: resolvedAiSearchPlan,
                    source: effectiveSource,
                    rawQuery,
                });
                if (hasDocumentDrivenPacket && simplePayload && !hasPayloadResults(simplePayload) && !shouldTryEmptyDocumentSemanticFallback) {
                    return res.status(200).json(buildSimpleResponsePayload({
                        payload: simplePayload,
                        searchMode: normalizedSearchMode,
                        planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                        ...simpleResponseContext,
                    }));
                }
            } catch (error) {
                if (isAbortLikeError(error, requestAbortController.signal, req)) {
                    throw error;
                }
                console.warn('[Simple Bedesten] fallback to legacy search:', error?.message || error);
                fallbackReason = String(error?.code || error?.message || 'simple_bedesten_error');
            }
        }

        if (shouldReturnCliResponseDirectly(simplePayload)) {
            return res.status(200).json(buildSimpleResponsePayload({
                payload: simplePayload || {
                    results: [],
                    retrievalDiagnostics: {
                        backendMode: 'simple_bedesten',
                        queryVariants: [],
                        selectedQueryVariant: null,
                        fallbackUsed: false,
                        fallbackReason,
                        upstream: 'bedesten',
                        zeroResultReason: 'no_candidates',
                    },
                },
                searchMode: normalizedSearchMode,
                planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                ...simpleResponseContext,
            }));
        }

        if (!ALLOW_LEGACY_FALLBACK) {
            return res.status(200).json(buildSimpleResponsePayload({
                payload: simplePayload || {
                    results: [],
                    retrievalDiagnostics: {
                        backendMode: 'simple_bedesten',
                        queryVariants: [],
                        selectedQueryVariant: null,
                        fallbackUsed: false,
                        fallbackReason,
                        upstream: 'bedesten',
                        zeroResultReason: 'no_candidates',
                    },
                },
                searchMode: normalizedSearchMode,
                planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                ...simpleResponseContext,
            }));
        }

        const legacyPayload = await searchLegalDecisionsViaMcp({
            source: effectiveSource,
            keyword,
            rawQuery,
            filters,
            aiSearchPlan: resolvedAiSearchPlan,
            abortSignal: requestAbortController.signal,
            userRole: req?.body?.userRole || '',
        });

        if (requestAbortController.signal.aborted) {
            return;
        }

        if (!hasPayloadResults(legacyPayload) && hasPayloadResults(simplePayload)) {
            return res.status(200).json(buildSimpleResponsePayload({
                payload: simplePayload,
                searchMode: normalizedSearchMode,
                planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
                fallbackUsed: true,
                fallbackReason: `${fallbackReason || 'legacy_fallback'}_legacy_no_results`,
                ...simpleResponseContext,
            }));
        }

        return res.status(200).json(buildLegacyResponsePayload({
            payload: legacyPayload,
            simplePayload,
            fallbackReason,
            planDiagnostics: normalizedProvidedPlan?.planDiagnostics || undefined,
            searchMode: normalizedSearchMode,
        }));
    } catch (error) {
        clearTimeout(globalTimer);
        if (globalTimedOut || error?.code === 'REQUEST_ABORTED' || requestAbortController.signal.aborted || req.aborted) {
            return;
        }
        const statusCode = Number(error?.status) || 500;
        console.error('Legal search error:', error);
        return res.status(statusCode).json({
            error: getSafeErrorMessage(error, 'Karar aramasi su anda kullanilamiyor.'),
        });
    } finally {
        clearTimeout(globalTimer);
    }
}
