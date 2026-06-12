import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    resolveEmbeddingRerankEnabledForRequest,
    resolveLegalSearchGlobalTimeoutMs,
} from '../backend/legal/search-decisions.js';

describe('search-decisions timeout config', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('keeps the production safety timeout by default', () => {
        vi.stubEnv('LEGAL_SEARCH_GLOBAL_TIMEOUT_MS', '');

        expect(resolveLegalSearchGlobalTimeoutMs()).toBe(55_000);
    });

    it('allows live benchmark runs to wait through Bedesten retry-after cooldowns', () => {
        vi.stubEnv('LEGAL_SEARCH_GLOBAL_TIMEOUT_MS', '180000');

        expect(resolveLegalSearchGlobalTimeoutMs()).toBe(180_000);
    });

});

describe('search-decisions embedding rerank config', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('auto-enables embedding rerank for long fact searches without manual keywords', () => {
        vi.stubEnv('LEGAL_EMBEDDING_RERANK_ENABLED', '');

        expect(resolveEmbeddingRerankEnabledForRequest({
            rawQuery: 'Bu uzun olay anlatiminda taraflar arasindaki hukuki uyusmazlik anlatilmaktadir. '.repeat(18),
            hasDocumentDrivenPacket: false,
            normalizedSearchMode: 'pro',
        })).toBe(true);
    });

    it('keeps embedding rerank off for short keyword searches by default', () => {
        vi.stubEnv('LEGAL_EMBEDDING_RERANK_ENABLED', '');

        expect(resolveEmbeddingRerankEnabledForRequest({
            rawQuery: 'kira temerrut tahliye',
            hasDocumentDrivenPacket: false,
            normalizedSearchMode: 'auto',
        })).toBe(false);
    });
});
