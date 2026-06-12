import { createHash } from 'node:crypto';
import { GEMINI_CREDENTIALS_CONFIGURED, getGeminiClient } from '../../backend/gemini/_shared.js';

const GEMINI_EMBEDDING_MODEL_NAME = process.env.GEMINI_EMBEDDING_MODEL_NAME || 'text-embedding-004';
const GEMINI_EMBEDDING_DIMENSION = Math.max(
    256,
    Math.min(3072, Number(process.env.GEMINI_EMBEDDING_DIMENSION || 768))
);
const EMBEDDING_MAX_TEXT_CHARS = 2048;
const CHUNK_CONCURRENCY = 3;
const DEFAULT_LOCAL_EMBEDDING_BASE_URL = 'http://localhost:8080/v1';
const DEFAULT_LOCAL_EMBEDDING_MODEL = 'intfloat/multilingual-e5-large';
const DEFAULT_LOCAL_RERANKER_BASE_URL = 'http://localhost:8081';
const DEFAULT_LOCAL_RERANKER_MODEL = 'BAAI/bge-reranker-v2-m3';
const EMBEDDING_PROMPT_STYLES = new Set(['gemini', 'e5', 'raw']);

const clamp = (value, min, max) => Math.min(Math.max(Number(value) || 0, min), max);

const normalizeEmbeddingText = (value = '') => String(value || '').replace(/\s+/g, ' ').trim();
const isEmbeddingDebugEnabled = () => String(process.env.LEGAL_EMBED_DEBUG || '').trim() === '1';
const logEmbeddingDebug = (event, payload = {}) => {
    if (!isEmbeddingDebugEnabled()) return;
    console.log(`[EMBED_DEBUG] ${event}`, JSON.stringify(payload));
};
const extractEmbeddingValues = (payload = null) => {
    const values = payload?.embeddings?.[0]?.values
        || payload?.embedding?.values
        || payload?.data?.[0]?.embedding;
    return Array.isArray(values) && values.length > 0 ? values : null;
};

const normalizeEmbeddingProvider = () =>
    String(process.env.LEGAL_EMBEDDING_PROVIDER || process.env.EMBEDDING_PROVIDER || '').trim().toLocaleLowerCase('tr-TR');

const isLocalEmbeddingProviderConfigured = () => normalizeEmbeddingProvider() === 'local';

const normalizeRerankerProvider = () =>
    String(process.env.LEGAL_RERANKER_PROVIDER || '').trim().toLocaleLowerCase('tr-TR');

const getCandidateId = (candidate = {}, index = 0) =>
    String(candidate?.documentId || candidate?.id || candidate?.documentUrl || candidate?.sourceUrl || '').trim()
    || `candidate-${index + 1}`;

const resolvePromptStyle = () => {
    const style = String(
        process.env.LEGAL_EMBEDDING_PROMPT_STYLE
        || process.env.EMBEDDING_PROMPT_STYLE
        || (isLocalEmbeddingProviderConfigured() ? 'e5' : 'gemini')
    ).trim().toLocaleLowerCase('tr-TR');
    return EMBEDDING_PROMPT_STYLES.has(style) ? style : 'gemini';
};

const formatEmbeddingInput = (text = '', taskType = 'RETRIEVAL_DOCUMENT') => {
    const normalizedText = normalizeEmbeddingText(text).slice(0, EMBEDDING_MAX_TEXT_CHARS);
    const promptStyle = resolvePromptStyle();
    if (promptStyle === 'raw') return normalizedText;
    if (promptStyle === 'e5') {
        return taskType === 'RETRIEVAL_QUERY'
            ? `query: ${normalizedText}`
            : `passage: ${normalizedText}`;
    }
    return taskType === 'RETRIEVAL_QUERY'
        ? `task: search result | query: ${normalizedText}`
        : `title: legal decision | text: ${normalizedText}`;
};

const getLocalEmbedding = async (text = '', taskType = 'RETRIEVAL_DOCUMENT') => {
    const input = formatEmbeddingInput(text, taskType);
    if (!input) return [];
    if (typeof fetch !== 'function') {
        throw new Error('local_embedding_fetch_unavailable');
    }

    const baseUrl = String(
        process.env.LEGAL_LOCAL_EMBEDDING_BASE_URL
        || process.env.LOCAL_EMBEDDING_BASE_URL
        || DEFAULT_LOCAL_EMBEDDING_BASE_URL
    ).trim().replace(/\/+$/g, '');
    const model = String(
        process.env.LEGAL_LOCAL_EMBEDDING_MODEL
        || process.env.LOCAL_EMBEDDING_MODEL
        || DEFAULT_LOCAL_EMBEDDING_MODEL
    ).trim();
    const apiKey = String(
        process.env.LEGAL_LOCAL_EMBEDDING_API_KEY
        || process.env.LOCAL_EMBEDDING_API_KEY
        || ''
    ).trim();
    const headers = {
        'Content-Type': 'application/json',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const response = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            model,
            input,
            encoding_format: 'float',
        }),
    });

    if (!response?.ok) {
        throw new Error(`local_embedding_http_${response?.status || 'error'}`);
    }

    const payload = await response.json();
    const values = extractEmbeddingValues(payload);
    if (!Array.isArray(values) || values.length === 0) {
        throw new Error('embedding_payload_invalid');
    }
    return values;
};

const createAsyncLimit = (concurrency = 3) => {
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

const SECTION_PATTERNS = [
    { key: 'olay', regex: /(?:^|\n)\s*(?:olay|maddi\s*vak[ai]|olayin\s*gelisimi)\s*[:;]/i, weight: 1.3 },
    { key: 'gerekce', regex: /(?:^|\n)\s*(?:gerekce|gerekçe|hukuki\s*degerlendirme|hukuki\s*değerlendirme)\s*[:;]/i, weight: 1.5 },
    { key: 'delil', regex: /(?:^|\n)\s*(?:delil|ispat\s*araclari|ispat\s*araçlari)\s*[:;]/i, weight: 1.1 },
    { key: 'karar', regex: /(?:^|\n)\s*(?:hukum|hüküm|sonuc|sonuç|bu\s*nedenle)\s*[:;]/i, weight: 0.4 },
];

export const isEmbeddingRerankEnabled = () =>
    String(process.env.LEGAL_EMBEDDING_RERANK_ENABLED || '').trim() === 'true'
    && (GEMINI_CREDENTIALS_CONFIGURED || isLocalEmbeddingProviderConfigured());

export const chunkDocumentForEmbedding = (documentText = '') => {
    const text = normalizeEmbeddingText(documentText);
    if (!text) return [];

    const sectionMatches = SECTION_PATTERNS
        .map(({ key, regex, weight }) => ({ key, weight, index: text.search(regex) }))
        .filter((item) => item.index >= 0)
        .sort((left, right) => left.index - right.index);

    if (sectionMatches.length > 0) {
        const sectionChunks = sectionMatches.map((section, index) => {
            const nextStart = sectionMatches[index + 1]?.index;
            const rawChunk = text.slice(
                section.index,
                nextStart && nextStart > section.index ? nextStart : Math.min(text.length, section.index + 1600)
            );
            return {
                key: section.key,
                text: normalizeEmbeddingText(rawChunk).slice(0, 1600),
                weight: section.weight,
            };
        });

        const filtered = sectionChunks.filter((chunk) => chunk.text.length > 50);
        if (filtered.length > 0) return filtered;
    }

    const words = text.split(/\s+/);
    return [
        { key: 'w0', text: words.slice(0, 150).join(' '), weight: 0.5 },
        { key: 'w1', text: words.slice(150, 450).join(' '), weight: 1.5 },
        { key: 'w2', text: words.slice(450, 700).join(' '), weight: 1.1 },
        { key: 'w3', text: words.slice(-150).join(' '), weight: 0.3 },
    ].filter((chunk) => normalizeEmbeddingText(chunk.text).length > 50);
};

export const getEmbedding = async (text, taskType = 'RETRIEVAL_DOCUMENT') => {
    const normalizedText = normalizeEmbeddingText(text).slice(0, EMBEDDING_MAX_TEXT_CHARS);

    if (isLocalEmbeddingProviderConfigured()) {
        return getLocalEmbedding(normalizedText, taskType);
    }

    if (!GEMINI_CREDENTIALS_CONFIGURED) {
        throw new Error('missing_gemini_api_key');
    }
    if (!normalizedText) return [];

    const ai = getGeminiClient();
    const response = await ai.models.embedContent({
        model: GEMINI_EMBEDDING_MODEL_NAME,
        contents: [normalizedText],
        config: {
            taskType,
            outputDimensionality: GEMINI_EMBEDDING_DIMENSION,
        },
    });

    const sdkValues = extractEmbeddingValues(response);
    if (Array.isArray(sdkValues) && sdkValues.length > 0) {
        logEmbeddingDebug('sdk_vector', {
            taskType,
            length: sdkValues.length,
            head: sdkValues.slice(0, 5),
            textHead: normalizedText.slice(0, 120),
        });
    }

    const values = sdkValues;
    if (!Array.isArray(values) || values.length === 0) {
        throw new Error('embedding_payload_invalid');
    }

    return values;
};

const cosineSimilarity = (left = [], right = []) => {
    const length = Math.min(Array.isArray(left) ? left.length : 0, Array.isArray(right) ? right.length : 0);
    if (length === 0) return 0;

    let dot = 0;
    let magLeft = 0;
    let magRight = 0;

    for (let index = 0; index < length; index += 1) {
        const a = Number(left[index] || 0);
        const b = Number(right[index] || 0);
        dot += a * b;
        magLeft += a * a;
        magRight += b * b;
    }

    if (magLeft === 0 || magRight === 0) return 0;
    return dot / (Math.sqrt(magLeft) * Math.sqrt(magRight));
};

export const computeEmbeddingScore = async ({
    queryEmbedding = [],
    documentText = '',
    documentId = '',
    cache = null,
} = {}) => {
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) return 0;

    const chunks = chunkDocumentForEmbedding(documentText);
    if (chunks.length === 0) return 0;

    const limit = createAsyncLimit(CHUNK_CONCURRENCY);
    const chunkScores = await Promise.all(chunks.map((chunk, index) => limit(async () => {
        const normalized = normalizeEmbeddingText(chunk.text);
        const chunkHash = createHash('sha1').update(normalized).digest('hex').slice(0, 12);
        const cacheKey = `${String(documentId || 'unknown').trim() || 'unknown'}::${index}::${chunkHash}`;

        let chunkEmbedding = cache?.get(cacheKey);
        if (!chunkEmbedding) {
            chunkEmbedding = await getEmbedding(normalized, 'RETRIEVAL_DOCUMENT');
            cache?.set(cacheKey, chunkEmbedding);
        }

        const similarity = cosineSimilarity(queryEmbedding, chunkEmbedding);
        return {
            key: chunk.key,
            index,
            similarity,
            weightedScore: similarity * Number(chunk.weight || 1),
            weight: Number(chunk.weight || 1),
            textHead: normalized.slice(0, 120),
        };
    })));

    const maxWeight = Math.max(...chunks.map((chunk) => Number(chunk.weight || 1)), 1);
    const bestChunk = chunkScores.reduce((best, current) =>
        !best || current.weightedScore > best.weightedScore ? current : best,
    null);
    const normalizedBestScore = Number(bestChunk?.weightedScore || 0) / maxWeight;

    logEmbeddingDebug('document_score', {
        documentId: String(documentId || 'unknown'),
        chunkCount: chunks.length,
        maxWeight,
        bestChunk,
        normalizedBestScore,
    });

    return clamp(normalizedBestScore, 0, 1);
};

export const mergeDocumentScores = ({
    lexicalScore = 0,
    embeddingScore = 0,
    proceduralShellBias = false,
    queryMode = 'default',
} = {}) => {
    const normalizedLexical = clamp(Number(lexicalScore || 0) / 2000, 0, 1);
    const normalizedEmbedding = clamp(embeddingScore, 0, 1);

    if (proceduralShellBias) {
        return Math.min(0.39, normalizedLexical * 0.35);
    }

    const isLongFact = String(queryMode || '').trim() === 'long_fact';
    const lexicalWeight = isLongFact ? 0.45 : 0.65;
    const embeddingWeight = isLongFact ? 0.55 : 0.35;

    return clamp(
        (normalizedLexical * lexicalWeight) + (normalizedEmbedding * embeddingWeight),
        0,
        1
    );
};

export const applyReciprocalRankFusion = ({
    candidates = [],
    rankLists = [],
    k = 60,
} = {}) => {
    const items = Array.isArray(candidates) ? candidates : [];
    const idToIndex = new Map(items.map((item, index) => [getCandidateId(item, index), index]));
    const scoreById = new Map(items.map((item, index) => [getCandidateId(item, index), 0]));
    const ranksById = new Map(items.map((item, index) => [getCandidateId(item, index), {}]));

    for (const rankList of Array.isArray(rankLists) ? rankLists : []) {
        const name = String(rankList?.name || `ranker_${ranksById.size + 1}`).trim();
        const ids = Array.isArray(rankList?.ids) ? rankList.ids : [];
        ids.forEach((rawId, rankIndex) => {
            const id = String(rawId || '').trim();
            if (!idToIndex.has(id)) return;
            const rank = rankIndex + 1;
            scoreById.set(id, Number(scoreById.get(id) || 0) + (1 / (Number(k) + rank)));
            ranksById.set(id, {
                ...(ranksById.get(id) || {}),
                [name]: rank,
            });
        });
    }

    return items
        .map((item, index) => {
            const id = getCandidateId(item, index);
            return {
                ...item,
                rrfScore: Number(scoreById.get(id) || 0),
                rrfRanks: ranksById.get(id) || {},
                __rrfOriginalIndex: index,
            };
        })
        .sort((left, right) => {
            if (right.rrfScore !== left.rrfScore) return right.rrfScore - left.rrfScore;
            return left.__rrfOriginalIndex - right.__rrfOriginalIndex;
        })
        .map(({ __rrfOriginalIndex, ...item }) => item);
};

const parseLocalRerankerScores = (payload = {}, candidateCount = 0) => {
    const rawResults = Array.isArray(payload?.results)
        ? payload.results
        : (Array.isArray(payload?.data) ? payload.data : []);
    const scores = new Array(candidateCount).fill(null);

    rawResults.forEach((entry, fallbackIndex) => {
        const index = Number.isInteger(entry?.index) ? entry.index : fallbackIndex;
        if (index < 0 || index >= candidateCount) return;
        const score = Number(entry?.score ?? entry?.relevance_score ?? entry?.relevanceScore ?? 0);
        scores[index] = Number.isFinite(score) ? score : 0;
    });

    return scores;
};

export const rerankWithOptionalCrossEncoder = async ({
    query = '',
    candidates = [],
} = {}) => {
    const items = Array.isArray(candidates) ? candidates : [];
    const provider = normalizeRerankerProvider();
    if (provider !== 'local' || items.length === 0) {
        return {
            results: items,
            diagnostics: {
                applied: false,
                provider: provider || 'none',
                reason: provider === 'local' ? 'empty_candidates' : 'provider_disabled',
            },
        };
    }

    if (typeof fetch !== 'function') {
        return {
            results: items,
            diagnostics: { applied: false, provider, reason: 'local_reranker_fetch_unavailable' },
        };
    }

    const baseUrl = String(
        process.env.LEGAL_LOCAL_RERANKER_BASE_URL
        || process.env.LOCAL_RERANKER_BASE_URL
        || DEFAULT_LOCAL_RERANKER_BASE_URL
    ).trim().replace(/\/+$/g, '');
    const model = String(
        process.env.LEGAL_LOCAL_RERANKER_MODEL
        || process.env.LOCAL_RERANKER_MODEL
        || DEFAULT_LOCAL_RERANKER_MODEL
    ).trim();

    try {
        const response = await fetch(`${baseUrl}/rerank`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                query: normalizeEmbeddingText(query),
                documents: items.map((item) => normalizeEmbeddingText(item?.text || item?.documentText || item?.summaryText || item?.ozet || item?.snippet || '')),
            }),
        });
        if (!response?.ok) {
            throw new Error(`local_reranker_http_${response?.status || 'error'}`);
        }
        const payload = await response.json();
        const scores = parseLocalRerankerScores(payload, items.length);
        if (!scores.some((score) => score !== null)) {
            throw new Error('local_reranker_payload_invalid');
        }

        const results = items
            .map((item, index) => ({
                ...item,
                crossEncoderScore: Number(scores[index] ?? 0),
                __crossEncoderIndex: index,
            }))
            .sort((left, right) => {
                if (right.crossEncoderScore !== left.crossEncoderScore) {
                    return right.crossEncoderScore - left.crossEncoderScore;
                }
                return left.__crossEncoderIndex - right.__crossEncoderIndex;
            })
            .map(({ __crossEncoderIndex, ...item }) => item);

        return {
            results,
            diagnostics: { applied: true, provider, model, scoredCount: results.length },
        };
    } catch (error) {
        return {
            results: items,
            diagnostics: {
                applied: false,
                provider,
                model,
                reason: error?.message || 'local_reranker_error',
            },
        };
    }
};
