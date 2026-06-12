import { describe, expect, it } from 'vitest';
import * as sourceStrategyModule from '../lib/legal/legal-source-strategy.js';

const buildOfficialSearchStrategy = sourceStrategyModule.buildOfficialSearchStrategy as (
    packet: unknown,
    options?: unknown,
) => any;

describe('official source strategy', () => {
    it('maps Yargitay metadata to hard search and verification constraints', () => {
        const strategy = buildOfficialSearchStrategy({
            preferredSource: 'yargitay',
            officialFields: {
                chamber: '10. Ceza Dairesi',
                legislationName: 'TCK',
                article: '43/1',
                mustInclude: ['zincirleme suc', 'tek eylem', 'uyusturucu ticareti'],
                mustExclude: ['hassas terazi'],
            },
        });

        expect(strategy).toMatchObject({
            source: 'yargitay',
            birimAdiCandidates: [],
            birimCodes: [],
            mustInclude: ['zincirleme suc', 'tek eylem', 'uyusturucu ticareti'],
            mustExclude: ['hassas terazi'],
            strictVerificationRequired: true,
        });
        expect(strategy.queryClauses).toContain('TCK 43/1 zincirleme suc tek eylem uyusturucu ticareti');
    });

    it('builds searchable TCK 43 clauses without pipe-only constraint syntax', () => {
        const strategy = buildOfficialSearchStrategy({
            preferredSource: 'yargitay',
            searchSeedText: 'uyusturucu madde ticareti ayni ortamda birden fazla kisiye madde verilmesi tck 43/1 zincirleme suc',
            primaryDomain: 'ceza',
        }, {
            rawText: 'uyusturucu madde ticareti ayni ortamda birden fazla kisiye madde verilmesi tck 43/1 zincirleme suc',
        });

        expect(strategy.strictVerificationRequired).toBe(false);
        expect(strategy.inferredStrictVerification).toBe(true);
        expect(strategy.queryClauses.some((query: string) => query.includes('|'))).toBe(false);
        expect(strategy.queryClauses).toContain('TCK 43/1 zincirleme suc uyusturucu madde ticareti');
        expect(strategy.queryClauses).not.toContain('hassas terazi');
    });

    it('does not inject TCK 43 single-act clauses into unrelated long civil searches', () => {
        const strategy = buildOfficialSearchStrategy({
            preferredSource: 'yargitay',
            searchSeedText: 'arsa payi karsiligi insaat yuklenici temerrudu eksik ifa gecikme tazminati',
            primaryDomain: 'borclar',
            requiredConcepts: ['arsa payi karsiligi insaat', 'gecikme tazminati', 'eksik ifa'],
        }, {
            rawText: 'Arsa payi karsiligi insaat sozlesmesi, yuklenici temerrudu, gec teslim, eksik ifa ve gecikme tazminati.',
        });

        const haystack = strategy.queryClauses.join(' ').toLocaleLowerCase('tr-TR');
        expect(haystack).not.toContain('birden fazla kisiye');
        expect(haystack).not.toContain('ayni anda');
        expect(haystack).not.toContain('tek eylem');
    });

    it('maps AYM fields to holding constraints', () => {
        const strategy = buildOfficialSearchStrategy({
            preferredSource: 'anayasa',
            officialFields: {
                rightOrFreedom: 'Adil yargilanma hakki',
                interventionClaim: 'Gerekceli karar hakki',
                decisionOutcome: 'Ihlal',
            },
        });

        expect(strategy).toMatchObject({
            source: 'anayasa',
            mustInclude: ['Adil yargilanma hakki', 'Gerekceli karar hakki', 'Ihlal'],
            strictVerificationRequired: true,
        });
    });
});
