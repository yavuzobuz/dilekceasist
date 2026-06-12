import { describe, expect, it } from 'vitest';
import { __testables as matrixTestables } from '../scripts/legal-live-matrix.mjs';
import { __testables as smokeTestables } from '../scripts/legal-live-domain-400-safe.mjs';
import { __testables as dashboardTestables } from '../scripts/legal-benchmark-dashboard.mjs';

describe('legal live report scripts', () => {
    it('marks the matrix markdown report as the main health report', () => {
        const markdown = matrixTestables.buildMarkdownReport(
            '14.03.2026 19:00:00',
            {
                total: 4,
                overallScore: 0.8,
                passCount: 3,
                borderlineCount: 1,
                failCount: 0,
                zeroResultRate: 0.05,
                fallbackUsageRate: 0.2,
                shortIssueScore: 0.9,
                targetOverallOk: true,
                branchFloorOk: true,
                zeroResultTargetOk: true,
            },
            [],
            [],
            [],
        );

        expect(markdown).toContain('Rapor tipi: matrix');
        expect(markdown).toContain('ana saglik gostergesidir');
    });

    it('treats explanation traces as a positive signal in the smoke report scorer', () => {
        expect(smokeTestables.hasExplanationSignal({
            matchedKeywords: [],
            matchedRequiredConcepts: [],
            selectionReason: 'Tam metin dogrulamasi gecti.',
            retrievalStage: 'full_text',
        })).toBe(true);

        const score = smokeTestables.toScore({
            detectedSkill: 'aile',
            expectedSkill: 'aile',
            expectedSource: 'yargitay',
            skillDiagnostics: { coreIssue: 'bosanma velayet nafaka' },
            topResults: [
                {
                    source: 'yargitay',
                    matchedKeywordCount: 0,
                    matchedKeywords: [],
                    selectionReason: 'Tam metin dogrulamasi gecti.',
                    retrievalStage: 'full_text',
                },
                { source: 'yargitay' },
                { source: 'yargitay' },
            ],
        });

        expect(score).toBeGreaterThanOrEqual(90);
    });

    it('splits live smoke cases into small batches and marks 429 errors as retryable', () => {
        expect(smokeTestables.chunkItems([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
        expect(smokeTestables.isRetryableLiveErrorMessage('HTTP 429: Too Many Requests')).toBe(true);
        expect(smokeTestables.isRetryableLiveErrorMessage('normal validation error')).toBe(false);
    });

    it('splits live matrix runs into small batches and marks timeout-like errors as retryable', () => {
        expect(matrixTestables.chunkItems(['a', 'b', 'c'], 2)).toEqual([['a', 'b'], ['c']]);
        expect(matrixTestables.isRetryableMatrixErrorMessage('timeout')).toBe(true);
        expect(matrixTestables.isRetryableMatrixErrorMessage('EPIPE: broken pipe')).toBe(true);
        expect(matrixTestables.isRetryableMatrixErrorMessage('unexpected schema error')).toBe(false);
    });

    it('uses top15 content rerank defaults for the live golden benchmark', () => {
        expect(dashboardTestables.DEFAULT_LIVE_ENV.LEGAL_CONTENT_RERANK_CANDIDATES).toBe('15');
        expect(Number(dashboardTestables.DEFAULT_LIVE_ENV.LEGAL_UNIFIED_RETRIEVAL_QUERY_LIMIT)).toBeGreaterThanOrEqual(10);
    });

    it('uses slower Bedesten defaults for long-text benchmark watching', () => {
        const env = dashboardTestables.resolveLiveEnv({
            LEGAL_GOLDEN_EVAL_DATASET: 'scripts/legal-longtext-set.json',
        }) as Record<string, string>;

        expect(env.LEGAL_SIMPLE_CONTENT_DOC_CONCURRENCY).toBe('1');
        expect(Number(env.LEGAL_BEDESTEN_REQUEST_THROTTLE_MS)).toBeGreaterThan(
            Number(dashboardTestables.DEFAULT_LIVE_ENV.LEGAL_BEDESTEN_REQUEST_THROTTLE_MS),
        );
        expect(Number(env.LEGAL_CONTENT_RERANK_CANDIDATES)).toBeLessThan(
            Number(dashboardTestables.DEFAULT_LIVE_ENV.LEGAL_CONTENT_RERANK_CANDIDATES),
        );
        expect(Number(env.LEGAL_GOLDEN_EVAL_CASE_COOLDOWN_MS)).toBeGreaterThan(
            Number(dashboardTestables.DEFAULT_LIVE_ENV.LEGAL_GOLDEN_EVAL_CASE_COOLDOWN_MS),
        );
    });
});
