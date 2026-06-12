// @ts-nocheck
import { describe, expect, it } from 'vitest';
import {
    buildPartialDiagnostics,
    buildScopeSummaries,
    collectTop5MatchedSignals,
    getScenarioApiRawQuery,
    getScenarioInputText,
    getScenarioSearchQuery,
    selectBenchmarkScenarios,
    signalMatchesConcept,
    summarizeBenchmarkRunHealth,
} from '../scripts/legal-golden-eval-utils.mjs';
import longTextCases from '../scripts/legal-longtext-set.json';

describe('legal golden eval signal collection', () => {
    it('counts evidence, required, and must concept matches from top results', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedEvidence: ['hassas terazi'],
                matchedEvidenceConcepts: ['paketleme materyali'],
                matchedRequiredConcepts: ['uyusturucu madde ticareti'],
                matchedMustConcepts: ['tck 188'],
            },
            {
                contentMatchedSubstantive: ['ticaret kasti'],
                matchedSupportConcepts: ['kullanici tanik beyani'],
            },
        ]);

        expect(signals).toEqual(expect.arrayContaining([
            'hassas terazi',
            'paketleme materyali',
            'uyusturucu madde ticareti',
            'tck 188',
            'ticaret kasti',
            'kullanici tanik beyani',
        ]));
    });

    it('infers legal phrases from token-level matches', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedQueryTokens: [
                    'uyusturucu',
                    'ticareti',
                    'kullanmak',
                    'bulundurma',
                    'kullanim',
                    'siniri',
                    'tck',
                    '188',
                ],
            },
        ]);

        expect(signals).toEqual(expect.arrayContaining([
            'uyusturucu madde ticareti',
            'kullanmak icin bulundurma',
            'kisisel kullanim',
            'tck 188',
        ]));
    });

    it('infers benchmark phrases from domain token evidence', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedQueryTokens: [
                    'fazla',
                    'calisma',
                    '270',
                    'ucret',
                    'hesap',
                    '6284',
                    'tedbir',
                    'ihlal',
                ],
            },
        ]);

        expect(signals).toEqual(expect.arrayContaining([
            '270 saat',
            'bordro',
            'uzaklastirma',
        ]));
    });

    it('infers civil, administrative, enforcement, and tax benchmark phrases', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedQueryTokens: [
                    '6284',
                    'konut',
                    'tedbir',
                    'ayipli',
                    'tuketici',
                    'kiymet',
                    'takdiri',
                    'icra',
                    'borcun',
                    'bulunmadigi',
                    'kamu',
                    'ihale',
                    'dusuk',
                    'teklif',
                    'para',
                    'cezasi',
                    'kademe',
                    'disiplin',
                    'belge',
                    'sahte',
                    'tarhiyat',
                    'anayasa',
                    'adil',
                    'yargilanma',
                    'hakki',
                ],
            },
        ]);

        expect(signals).toEqual(expect.arrayContaining([
            'ortak konut',
            'koruyucu tedbir',
            'ayipli mal',
            'kiymet takdiri',
            'menfi tespit',
            'kamu ihalesi',
            'asiri dusuk teklif',
            'para cezasi',
            'kademe ilerlemesi',
            'yaniltici belge',
            'resen tarhiyat',
            'hak ihlali',
        ]));
    });

    it('infers unresolved live-benchmark must concepts from aliases and inflections', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedQueryTokens: [
                    'is',
                    'kazasi',
                    'sgk',
                    'rucu',
                    'ihtiyac',
                    'tahliye',
                    'kiralananin',
                    'tbk',
                    '350',
                    'pay',
                    'sahipligi',
                    'cagri',
                    'usulsuzlugu',
                    'imar',
                    'plani',
                    'yapi',
                    'ruhsati',
                    'kazanilmis',
                    'hak',
                    'sahte',
                    'fatura',
                    'katma',
                    'deger',
                    'vergisi',
                    'indirimi',
                    'vergi',
                    'ziyai',
                    'resen',
                    'tarhiyat',
                    'ispat',
                    'yuku',
                ],
            },
        ]);

        expect(signals).toEqual(expect.arrayContaining([
            'is kazasi',
            'rucu',
            'ihtiyac nedeniyle tahliye',
            'kiralanan',
            'tbk 350',
            'pay sahipligi',
            'cagri usulsuzlugu',
            'imar plani',
            'yapi ruhsati',
            'kazanilmis hak',
            'sahte fatura',
            'kdv indirimi',
            'vergi ziya',
            'resen tarhiyat',
            'ispat yuku',
        ]));
    });

    it('infers construction contract must concepts from long-text result evidence', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedFactPattern: [
                    'yuklenici',
                    'bagimsiz bolum',
                    'ayipli is',
                    'eksik ifa',
                    'teslim',
                    'sozlesme',
                ],
                contentMatchedQueryTokens: [
                    'insaat',
                    'tazminati',
                    'sozlesmesi',
                ],
            },
        ]);

        expect(signals).toEqual(expect.arrayContaining([
            'arsa payi karsiligi insaat',
            'gecikme tazminati',
            'eksik ifa',
        ]));
    });

    it('matches benchmark must concepts with generic loose token coverage', () => {
        const signals = collectTop5MatchedSignals([
            {
                contentMatchedQueryTokens: [
                    'ayipli',
                    'arac',
                    'bedelinin',
                    'iadesi',
                    'gizli',
                    'ayip',
                ],
            },
        ]);

        expect(signalMatchesConcept(signals, 'ayipli arac')).toBe(true);
        expect(signalMatchesConcept(signals, 'bedel iadesi')).toBe(true);
        expect(signalMatchesConcept(signals, 'gizli ayip')).toBe(true);
    });

    it('separates Bedesten and external source summaries for live scoring', () => {
        const scope = buildScopeSummaries([
            {
                id: 'ceza-uyusturucu',
                expected: { domain: 'ceza' },
                status: 'pass',
                resultCount: 3,
                mustHitRate: 1,
                checks: { rateLimited: false, hasResults: true, domainPass: true, birimPass: true },
            },
            {
                id: 'anayasa-norm-denetimi',
                expected: { domain: 'anayasa' },
                status: 'fail',
                resultCount: 0,
                mustHitRate: 0,
                checks: { rateLimited: false, hasResults: false, domainPass: true, birimPass: true },
            },
        ]);

        expect(scope.bedesten.total).toBe(1);
        expect(scope.bedesten.passCount).toBe(1);
        expect(scope.bedesten.zeroResultRate).toBe(0);
        expect(scope.external.total).toBe(1);
        expect(scope.external.failCount).toBe(1);
        expect(scope.external.zeroResultRate).toBe(1);
    });

    it('excludes infrastructure partials from Bedesten quality summaries', () => {
        const scope = buildScopeSummaries([
            {
                id: 'quality-partial',
                expected: { domain: 'ticaret' },
                status: 'partial',
                partialKind: 'quality',
                resultCount: 3,
                mustHitRate: 0.5,
                checks: { rateLimited: false, bedestenTimeout: false, hasResults: true, domainPass: true, birimPass: true },
            },
            {
                id: 'timeout-partial',
                expected: { domain: 'ticaret' },
                status: 'partial',
                partialKind: 'dependency_timeout',
                resultCount: 0,
                mustHitRate: 0,
                checks: { rateLimited: false, bedestenTimeout: true, hasResults: false, domainPass: false, birimPass: false },
            },
        ]);

        expect(scope.bedesten.partialCount).toBe(2);
        expect(scope.bedesten.qualityPartialCount).toBe(1);
        expect(scope.bedesten.infraPartialCount).toBe(1);
        expect(scope.bedesten.evaluatedTotal).toBe(1);
        expect(scope.bedesten.usableRate).toBe(0.5);
        expect(scope.bedesten.zeroResultRate).toBe(0);
    });

    it('builds partial-case diagnostics with missing concepts, top5 ids, evidence spans, and query family', () => {
        const diagnostics = buildPartialDiagnostics({
            mustConcepts: ['sgk', 'rucu', 'kusur orani', '5510 21'],
            mustHits: ['sgk', 'rucu'],
            results: [
                {
                    documentId: 'doc-1',
                    title: 'SGK rucu alacagi',
                    contentMatchedEvidence: ['sgk rucu alacagi'],
                    matchedMustConcepts: ['sgk', 'rucu'],
                    matchedEvidenceConcepts: ['is kazasi'],
                    summaryText: 'Is kazasi nedeniyle SGK rucu alacagi ve kusur incelemesi tartisilmistir.',
                },
                {
                    id: 'doc-2',
                    documentUrl: 'https://example.test/doc-2',
                    contentMatchedQueryCore: ['5510 sayili kanun'],
                    contentMatchedFactPattern: ['kusur incelemesi'],
                    snippet: '5510 sayili Kanun kapsaminda kusur incelemesi yapilmistir.',
                },
            ],
            retrievalDiagnostics: {
                searchVariantAttempts: [
                    { query: '"is kazasi"+"sgk"+"rucu"', mode: 'strict' },
                    { query: '5510 21 kusur orani', mode: 'article' },
                ],
            },
        });

        expect(diagnostics.missingMustConcepts).toEqual(['kusur orani', '5510 21']);
        expect(diagnostics.top5DocumentIds).toEqual(['doc-1', 'doc-2']);
        expect(diagnostics.queryFamilyUsed).toEqual([
            { query: '"is kazasi"+"sgk"+"rucu"', mode: 'strict' },
            { query: '5510 21 kusur orani', mode: 'article' },
        ]);
        expect(diagnostics.evidenceSpans).toEqual(expect.arrayContaining([
            expect.objectContaining({
                documentId: 'doc-1',
                concept: 'sgk rucu alacagi',
                field: 'contentMatchedEvidence',
            }),
            expect.objectContaining({
                documentId: 'doc-2',
                concept: '5510 sayili kanun',
                field: 'contentMatchedQueryCore',
            }),
        ]));
    });

    it('marks consecutive rate-limit and timeout cases as an invalid infra benchmark run', () => {
        const results = Array.from({ length: 4 }, (_, index) => ({
            id: `case-${index + 1}`,
            status: 'partial',
            partialKind: index % 2 === 0 ? 'rate_limited' : 'dependency_timeout',
            checks: {
                rateLimited: index % 2 === 0,
                bedestenTimeout: true,
                hasResults: false,
            },
        }));

        const health = summarizeBenchmarkRunHealth({
            results,
            totalCases: 34,
            minCompleted: 4,
            maxInfraRate: 0.75,
            maxInfraStreak: 4,
        });

        expect(health.status).toBe('infra_unhealthy');
        expect(health.abortRecommended).toBe(true);
        expect(health.finalWriteAllowed).toBe(false);
        expect(health.reason).toBe('infra_streak');
    });

    it('keeps quality partials eligible for final benchmark output', () => {
        const results = [
            {
                id: 'pass',
                status: 'pass',
                checks: { rateLimited: false, bedestenTimeout: false, hasResults: true },
            },
            {
                id: 'quality-partial',
                status: 'partial',
                partialKind: 'quality',
                checks: { rateLimited: false, bedestenTimeout: false, hasResults: true },
            },
        ];

        const health = summarizeBenchmarkRunHealth({
            results,
            totalCases: 34,
            minCompleted: 2,
            maxInfraRate: 0.75,
            maxInfraStreak: 4,
        });

        expect(health.status).toBe('ok');
        expect(health.abortRecommended).toBe(false);
        expect(health.finalWriteAllowed).toBe(true);
    });

    it('does not treat recovered rate-limit cases with results as infra unhealthy', () => {
        const results = [
            {
                id: 'recovered-1',
                status: 'pass',
                resultCount: 15,
                checks: { rateLimited: true, bedestenTimeout: false, hasResults: true },
            },
            {
                id: 'recovered-2',
                status: 'partial',
                partialKind: 'quality',
                resultCount: 7,
                checks: { rateLimited: true, bedestenTimeout: false, hasResults: true },
            },
        ];

        const health = summarizeBenchmarkRunHealth({
            results,
            totalCases: 4,
            minCompleted: 2,
            maxInfraRate: 0.75,
            maxInfraStreak: 2,
        });

        expect(health.status).toBe('ok');
        expect(health.abortRecommended).toBe(false);
        expect(health.finalWriteAllowed).toBe(true);
        expect(health.infraCount).toBe(0);
    });

    it('selects explicit smoke case ids before applying a case limit', () => {
        const dataset = [
            { id: 'ceza-a' },
            { id: 'is-a' },
            { id: 'borclar-a' },
            { id: 'vergi-a' },
        ];

        expect(selectBenchmarkScenarios({
            dataset,
            caseIds: ['vergi-a', 'ceza-a'],
            limit: 1,
        }).map((item) => item.id)).toEqual(['ceza-a']);

        expect(selectBenchmarkScenarios({
            dataset,
            limit: 2,
        }).map((item) => item.id)).toEqual(['ceza-a', 'is-a']);
    });

    it('sends long fact text to the API so Bedesten keywords are extracted internally', () => {
        const scenario = {
            id: 'long-case',
            query: 'short fixture title',
            longText: 'Bu uzun olay metni ekranda ve raporda gorunur; Bedesten aramasi icin dogrudan kullanilmaz.',
        };

        expect(getScenarioInputText(scenario)).toBe(scenario.longText);
        expect(getScenarioApiRawQuery(scenario)).toBe(scenario.longText);
        expect(getScenarioSearchQuery(scenario)).toBe(scenario.query);
    });

    it('keeps long text benchmark cases as real long-form inputs', () => {
        expect(longTextCases.length).toBeGreaterThanOrEqual(3);
        for (const item of longTextCases) {
            expect(item.query.length).toBeLessThan(80);
            expect(item.longText.length).toBeGreaterThanOrEqual(700);
            expect(item.longText.length).toBeLessThanOrEqual(1000);
            expect(getScenarioInputText(item)).toBe(item.longText);
            expect(getScenarioApiRawQuery(item)).toBe(item.longText);
            expect(getScenarioSearchQuery(item)).toBe(item.query);
            expect(item.legalSearchPacket?.queryMode).toBe('long_fact');
            expect(item.legalSearchPacket?.caseType).toBeUndefined();
            expect(item.filters?.searchArea).toBe('auto');
        }
    });
});
