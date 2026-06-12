// @ts-nocheck
import { describe, expect, it } from 'vitest';
import { __testables } from '../scripts/legal-benchmark-dashboard.mjs';

describe('legal benchmark dashboard helpers', () => {
    it('parses golden eval progress lines into live events', () => {
        expect(__testables.parseGoldenEvalLine('[golden-eval] 4/34 is-fazla-mesai-puantaj start')).toMatchObject({
            type: 'case_start',
            index: 4,
            total: 34,
            id: 'is-fazla-mesai-puantaj',
        });

        expect(__testables.parseGoldenEvalLine('[golden-eval] is-fazla-mesai-puantaj done status=pass results=5 must=67% retries=0')).toMatchObject({
            type: 'case_done',
            id: 'is-fazla-mesai-puantaj',
            status: 'pass',
            resultCount: 5,
            mustHitPercent: 67,
            retries: 0,
        });
    });

    it('separates Bedesten score from AYM source coverage cases', () => {
        const snapshot = __testables.buildLiveSnapshot({
            generatedAt: '2026-05-11T10:00:00.000Z',
            results: [
                {
                    id: 'ceza',
                    expected: { domain: 'ceza', birim: 'C10' },
                    status: 'pass',
                    resultCount: 4,
                    mustHitRate: 1,
                    checks: { domainPass: true, birimPass: true, rateLimited: false, hasResults: true },
                },
                {
                    id: 'anayasa-norm-denetimi',
                    expected: { domain: 'anayasa' },
                    status: 'fail',
                    resultCount: 0,
                    mustHitRate: 0,
                    checks: { domainPass: true, birimPass: true, rateLimited: false, hasResults: false },
                },
            ],
        });

        expect(snapshot.all.pass).toBe(1);
        expect(snapshot.all.fail).toBe(1);
        expect(snapshot.bedesten.total).toBe(1);
        expect(snapshot.bedesten.pass).toBe(1);
        expect(snapshot.external.total).toBe(1);
        expect(snapshot.external.fail).toBe(1);
        expect(snapshot.bedesten.usableRate).toBe(1);
    });

    it('uses golden-eval summary aliases and explicit sourceScope for dashboard metrics', () => {
        const snapshot = __testables.buildLiveSnapshot({
            generatedAt: '2026-05-11T10:00:00.000Z',
            results: [
                {
                    id: 'bedesten-partial',
                    expected: { domain: 'ticaret' },
                    status: 'partial',
                    resultCount: 5,
                    mustHitRate: 0.5,
                    checks: { domainPass: true, birimPass: true, rateLimited: false, hasResults: true },
                },
                {
                    id: 'aym-bireysel',
                    sourceScope: 'external',
                    expected: { domain: 'genel_hukuk' },
                    status: 'pass',
                    resultCount: 2,
                    mustHitRate: 1,
                    checks: { domainPass: true, birimPass: true, rateLimited: false, hasResults: true },
                },
            ],
        });

        expect(snapshot.bedesten.partialCount).toBe(1);
        expect(snapshot.bedesten.failCount).toBe(0);
        expect(snapshot.bedesten.evaluatedTotal).toBe(1);
        expect(snapshot.external.passCount).toBe(1);
        expect(snapshot.external.total).toBe(1);
    });

    it('keeps infrastructure partials out of quality usable rate', () => {
        const snapshot = __testables.buildLiveSnapshot({
            generatedAt: '2026-05-11T10:00:00.000Z',
            results: [
                {
                    id: 'pass',
                    expected: { domain: 'ceza' },
                    status: 'pass',
                    resultCount: 3,
                    mustHitRate: 1,
                    checks: { domainPass: true, birimPass: true, rateLimited: false, bedestenTimeout: false, hasResults: true },
                },
                {
                    id: 'infra-partial',
                    expected: { domain: 'ceza' },
                    status: 'partial',
                    partialKind: 'rate_limited',
                    resultCount: 0,
                    mustHitRate: 0,
                    checks: { domainPass: false, birimPass: false, rateLimited: true, bedestenTimeout: false, hasResults: false },
                },
            ],
        });

        expect(snapshot.bedesten.partialCount).toBe(1);
        expect(snapshot.bedesten.qualityPartialCount).toBe(0);
        expect(snapshot.bedesten.infraPartialCount).toBe(1);
        expect(snapshot.bedesten.evaluatedTotal).toBe(1);
        expect(snapshot.bedesten.usableRate).toBe(0.5);
        expect(snapshot.bedesten.zeroResultRate).toBe(0);
    });

    it('counts recovered 429 cases with results as quality-evaluable', () => {
        const snapshot = __testables.buildLiveSnapshot({
            generatedAt: '2026-05-12T10:00:00.000Z',
            results: [
                {
                    id: 'recovered',
                    expected: { domain: 'ceza' },
                    status: 'pass',
                    resultCount: 15,
                    mustHitRate: 1,
                    checks: { domainPass: true, birimPass: true, rateLimited: true, bedestenTimeout: false, hasResults: true },
                },
            ],
        });

        expect(snapshot.bedesten.evaluatedTotal).toBe(1);
        expect(snapshot.bedesten.infraPartialCount).toBe(0);
        expect(snapshot.bedesten.passCount).toBe(1);
        expect(snapshot.bedesten.avgMustHitRate).toBe(1);
    });

    it('selects newer invalid benchmark artifacts without treating them as the valid final output', () => {
        const selected = __testables.selectBenchmarkPayload({
            finalPayload: {
                generatedAt: '2026-05-11T10:00:00.000Z',
                summary: { runStatus: 'ok' },
                results: [{ id: 'valid', status: 'pass', checks: { hasResults: true } }],
            },
            invalidPayload: {
                generatedAt: '2026-05-12T10:00:00.000Z',
                summary: { runStatus: 'infra_unhealthy' },
                results: [{ id: 'invalid', status: 'partial', checks: { rateLimited: true } }],
            },
        });

        expect(selected.artifactKind).toBe('invalid');
        expect(selected.payload.results[0].id).toBe('invalid');

        const snapshot = __testables.buildLiveSnapshot({
            generatedAt: selected.payload.generatedAt,
            results: selected.payload.results,
            runStatus: selected.payload.summary.runStatus,
            artifactKind: selected.artifactKind,
        });

        expect(snapshot.runStatus).toBe('infra_unhealthy');
        expect(snapshot.artifactKind).toBe('invalid');
    });

    it('renders a browser dashboard with SSE and benchmark source notes', () => {
        const html = __testables.buildDashboardHtml({
            sourceNotes: [
                { name: 'TurkishLegalBench', scope: 'external_dataset', url: 'https://example.com' },
            ],
        });

        expect(html).toContain('EventSource');
        expect(html).toContain('/api/snapshot');
        expect(html).toContain('Bedesten kapsami');
        expect(html).toContain('TurkishLegalBench');
    });
});
