// @ts-nocheck
import { afterEach, describe, expect, it, vi } from 'vitest';

const embedContentMock = vi.hoisted(() => vi.fn());

vi.mock('@google/genai', () => ({
    GoogleGenAI: vi.fn(function GoogleGenAI() {
        return {
        models: {
            embedContent: embedContentMock,
        },
        };
    }),
}));

import * as embeddingReranker from '../lib/legal/embeddingReranker.js';

describe('embeddingReranker', () => {
    afterEach(() => {
        embedContentMock.mockReset();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('caps procedural shell merged score below 0.4 and keeps scores normalized', () => {
        expect(embeddingReranker.mergeDocumentScores({
            lexicalScore: 4000,
            embeddingScore: 0.98,
            proceduralShellBias: true,
        })).toBeLessThan(0.4);

        expect(embeddingReranker.mergeDocumentScores({
            lexicalScore: 2500,
            embeddingScore: 1.4,
            proceduralShellBias: false,
        })).toBeLessThanOrEqual(1);
    });

    it('returns 0 for empty embedding inputs', async () => {
        await expect(embeddingReranker.computeEmbeddingScore({
            queryEmbedding: [],
            documentText: '',
            documentId: 'doc-empty',
            cache: new Map(),
        })).resolves.toBe(0);
    });

    it('reuses chunk embeddings from cache for the same document', async () => {
        embedContentMock.mockResolvedValue({
            embedding: { values: [1, 0, 0] },
        });
        process.env.GEMINI_API_KEY = 'test-key';

        const cache = new Map();
        const text = [
            'OLAY: Kiraciya ihtar gonderildi ve tahliye taahhudune dayali takip yapildi.',
            'GEREKCE: Mahkeme kiralananin tahliyesi ve hakli ihtar sartlarini tartisti.',
            'DELIL: Sozlesme, ihtarname ve icra takip dosyasi incelendi.',
            'HUKUM: Davanin kabulune karar verildi.',
        ].join(' ');

        const first = await embeddingReranker.computeEmbeddingScore({
            queryEmbedding: [1, 0, 0],
            documentText: text,
            documentId: 'doc-1',
            cache,
        });
        const firstCallCount = embedContentMock.mock.calls.length;

        const second = await embeddingReranker.computeEmbeddingScore({
            queryEmbedding: [1, 0, 0],
            documentText: text,
            documentId: 'doc-1',
            cache,
        });

        expect(first).toBeGreaterThan(0);
        expect(second).toBe(first);
        expect(embedContentMock.mock.calls.length).toBe(firstCallCount);
    });

    it('uses local OpenAI-compatible e5 embeddings with query and passage prefixes', async () => {
        vi.stubEnv('LEGAL_EMBEDDING_PROVIDER', 'local');
        vi.stubEnv('LEGAL_LOCAL_EMBEDDING_BASE_URL', 'http://localhost:8080/v1');
        vi.stubEnv('LEGAL_LOCAL_EMBEDDING_MODEL', 'intfloat/multilingual-e5-large');
        vi.stubEnv('LEGAL_EMBEDDING_PROMPT_STYLE', 'e5');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ data: [{ embedding: [0.2, 0.4, 0.8] }] }),
        }));

        await expect(embeddingReranker.getEmbedding('Kira temerrut tahliye', 'RETRIEVAL_QUERY'))
            .resolves.toEqual([0.2, 0.4, 0.8]);
        await expect(embeddingReranker.getEmbedding('Karar metni', 'RETRIEVAL_DOCUMENT'))
            .resolves.toEqual([0.2, 0.4, 0.8]);

        const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body || '{}')));
        expect(String(fetch.mock.calls[0][0])).toBe('http://localhost:8080/v1/embeddings');
        expect(bodies[0]).toMatchObject({
            model: 'intfloat/multilingual-e5-large',
            input: 'query: Kira temerrut tahliye',
            encoding_format: 'float',
        });
        expect(bodies[1]).toMatchObject({
            model: 'intfloat/multilingual-e5-large',
            input: 'passage: Karar metni',
            encoding_format: 'float',
        });
    });

    it('combines lexical, dense, reranker, and favorability ranks with reciprocal rank fusion', () => {
        const fused = embeddingReranker.applyReciprocalRankFusion({
            candidates: [
                { documentId: 'a', contentScore: 1000 },
                { documentId: 'b', contentScore: 5000 },
                { documentId: 'c', contentScore: 10 },
            ],
            rankLists: [
                { name: 'lexical', ids: ['a', 'b', 'c'] },
                { name: 'dense', ids: ['b', 'a', 'c'] },
                { name: 'reranker', ids: ['a', 'c', 'b'] },
                { name: 'favorability', ids: ['c', 'a', 'b'] },
            ],
        });

        expect(fused.map((item) => item.documentId)).toEqual(['a', 'b', 'c']);
        expect(fused[0].rrfScore).toBeGreaterThan(fused[1].rrfScore);
        expect(fused[0].rrfRanks).toMatchObject({
            lexical: 1,
            dense: 2,
            reranker: 1,
            favorability: 2,
        });
    });

    it('returns fallback diagnostics when the optional local reranker endpoint is down', async () => {
        vi.stubEnv('LEGAL_RERANKER_PROVIDER', 'local');
        vi.stubEnv('LEGAL_LOCAL_RERANKER_BASE_URL', 'http://localhost:9000');
        vi.stubEnv('LEGAL_LOCAL_RERANKER_MODEL', 'BAAI/bge-reranker-v2-m3');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 503,
            json: async () => ({}),
        }));

        const reranked = await embeddingReranker.rerankWithOptionalCrossEncoder({
            query: 'marka logo benzerligi karistirilma ihtimali',
            candidates: [
                { documentId: 'a', text: 'marka hakkina tecavuz' },
                { documentId: 'b', text: 'usuli ret' },
            ],
        });

        expect(reranked.results.map((item) => item.documentId)).toEqual(['a', 'b']);
        expect(reranked.diagnostics).toMatchObject({
            applied: false,
            provider: 'local',
            reason: 'local_reranker_http_503',
        });
    });
});
