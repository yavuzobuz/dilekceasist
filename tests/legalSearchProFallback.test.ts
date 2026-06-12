// @ts-nocheck
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const normalizeAiLegalSearchPlanWithDiagnostics = vi.fn();
const searchLegalDecisionsViaMcp = vi.fn();

vi.mock('../backend/gemini/legal-search-plan-core.js', () => ({
    normalizeAiLegalSearchPlanWithDiagnostics,
    generateLegalSearchPlanWithDiagnostics: vi.fn().mockResolvedValue(null),
    expandQueryWithGemini: vi.fn().mockResolvedValue([]),
}));

vi.mock('../lib/legal/mcpLegalSearch.js', () => ({
    searchLegalDecisionsViaMcp,
}));

vi.mock('../lib/legal/legal-multi-search.js', () => ({
    multiStrategySearch: vi.fn().mockResolvedValue({ results: [], _metadata: {} }),
}));

vi.mock('../lib/legal/legal-strategy-builder.js', () => ({
    buildSearchStrategies: vi.fn().mockResolvedValue([]),
}));

const createJsonResponse = (payload: any, status = 200) =>
    new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const createRes = () => ({
    statusCode: 200,
    payload: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.payload = data; return this; },
    end() { return this; },
    setHeader() {},
});

describe('search-decisions simple backend', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('GEMINI_LEGAL_QUERY_EXPANSION_API_KEY', '');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        normalizeAiLegalSearchPlanWithDiagnostics.mockReset();
        searchLegalDecisionsViaMcp.mockReset();
    });

    it('uses the simple Bedesten backend as the primary path', async () => {
        const fetchMock = vi.fn().mockImplementation(() => createJsonResponse({
            data: {
                emsalKararList: [
                    {
                        documentId: '112233',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '9. Hukuk Dairesi',
                        esasNo: '2024/10',
                        kararNo: '2024/20',
                        kararTarihiStr: '01.01.2024',
                    },
                ],
                total: 1,
            },
        }));
        vi.stubGlobal('fetch', fetchMock);

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'ise iade gecersiz fesih',
                rawQuery: 'ise iade gecersiz fesih',
                filters: { searchArea: 'hukuk' },
                legalSearchPacket: {
                    primaryDomain: 'is_hukuku',
                    caseType: 'ise iade',
                    requiredConcepts: ['ise iade', 'gecersiz fesih'],
                    supportConcepts: ['bosta gecen sure ucreti'],
                    preferredSource: 'yargitay',
                    preferredBirimCodes: ['H9'],
                    searchSeedText: 'Ise iade gecersiz fesih',
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.payload?.results).toHaveLength(1);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('simple_bedesten');
        expect(res.payload?.retrievalDiagnostics?.fallbackUsed).toBe(false);
        expect(res.payload?.retrievalDiagnostics?.packetApplied).toBe(true);
        expect(res.payload?.retrievalDiagnostics?.packetPrimaryDomain).toBe('is_hukuku');
        expect(res.payload?.retrievalDiagnostics?.packetRequiredConceptCount).toBe(2);
    }, 25000);

    it('returns deterministic evaluation groups for simple backend results', async () => {
        const fetchMock = vi.fn().mockImplementation((url) => {
            const normalizedUrl = String(url || '');
            if (normalizedUrl.includes('searchDocuments')) {
                return createJsonResponse({
                    data: {
                        emsalKararList: [
                            {
                                documentId: 'davali-red',
                                itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                                birimAdi: '3. Hukuk Dairesi',
                                esasNo: '2024/11',
                                kararNo: '2024/22',
                                kararTarihiStr: '02.01.2024',
                                ozet: 'Davanin reddine karar verilmesi gerektigi kabul edilmistir.',
                            },
                        ],
                        total: 1,
                    },
                });
            }
            if (normalizedUrl.includes('getDocumentContent')) {
                return createJsonResponse({
                    data: {
                        content: Buffer.from('Davanin reddine karar verilmesi gerektigi kabul edilmistir.', 'utf-8').toString('base64'),
                        mimeType: 'text/plain',
                    },
                });
            }
            throw new Error(`Unexpected fetch url: ${normalizedUrl}`);
        });
        vi.stubGlobal('fetch', fetchMock);

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'davanin reddi',
                rawQuery: 'Davali davanin reddini destekleyen karar ariyor.',
                searchMode: 'pro',
                userRole: 'Davali',
                legalSearchPacket: {
                    primaryDomain: 'borclar',
                    searchSeedText: 'davanin reddi',
                    requiredConcepts: ['davanin reddi'],
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(res.statusCode).toBe(200);
        expect(res.payload?.results).toHaveLength(1);
        expect(res.payload?.evaluationGroups?.davali_lehine?.[0]?.documentId).toBe('davali-red');
        expect(res.payload?.evaluationGroups?.davaci_lehine || []).toHaveLength(0);
    }, 25000);

    it('does not broaden to legacy fallback after strict holding verification rejects candidates', async () => {
        const fetchMock = vi.fn().mockImplementation((url) => {
            const normalizedUrl = String(url || '');
            if (normalizedUrl.includes('searchDocuments')) {
                return createJsonResponse({
                    data: {
                        emsalKararList: [
                            {
                                documentId: 'strict-shell',
                                itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                                birimAdi: '8. Ceza Dairesi',
                                esasNo: '2024/17463',
                                kararNo: '2025/5941',
                                kararTarihiStr: '07.07.2025',
                            },
                        ],
                        total: 1,
                    },
                });
            }
            if (normalizedUrl.includes('getDocumentContent')) {
                return createJsonResponse({
                    data: {
                        content: Buffer.from(
                            'Uyusturucu madde ticareti, fiziki takip, hassas terazi ve temyiz isteminin esastan reddi ile hukmun onanmasi.',
                            'utf-8'
                        ).toString('base64'),
                        mimeType: 'text/plain',
                    },
                });
            }
            throw new Error(`Unexpected fetch url: ${normalizedUrl}`);
        });
        vi.stubGlobal('fetch', fetchMock);

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'yargitay',
                keyword: 'ayni evde ayni anda birden fazla kisiye uyusturucu verilmesi tek eylem',
                rawQuery: 'ayni evde ayni anda birden fazla kisiye uyusturucu verilmesi tek eylem TCK 43 zincirleme suc',
                searchMode: 'pro',
                legalSearchPacket: {
                    preferredSource: 'yargitay',
                    primaryDomain: 'ceza',
                    officialFields: {
                        mustInclude: ['TCK 43/1', 'zincirleme suc', 'tek eylem'],
                    },
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(res.payload?.results).toEqual([]);
        expect(res.payload?.retrievalDiagnostics?.strictVerificationApplied).toBe(true);
        expect(res.payload?.retrievalDiagnostics?.zeroResultReason).toBe('strict_gate');
    }, 25000);

    it('can start from legalSearchPacket even when keyword and rawQuery are empty', async () => {
        const fetchMock = vi.fn().mockImplementation(() => createJsonResponse({
            data: {
                emsalKararList: [
                    {
                        documentId: '445566',
                        itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                        birimAdi: '9. Hukuk Dairesi',
                        esasNo: '2024/44',
                        kararNo: '2024/88',
                        kararTarihiStr: '02.02.2024',
                    },
                ],
                total: 1,
            },
        }));
        vi.stubGlobal('fetch', fetchMock);

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: '',
                rawQuery: '',
                filters: { searchArea: 'hukuk' },
                legalSearchPacket: {
                    primaryDomain: 'is_hukuku',
                    caseType: 'ise iade',
                    requiredConcepts: ['ise iade', 'gecersiz fesih'],
                    supportConcepts: ['bosta gecen sure ucreti'],
                    searchSeedText: 'Ise iade gecersiz fesih',
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(res.statusCode).toBe(200);
        expect(res.payload?.results).toHaveLength(1);
        expect(res.payload?.retrievalDiagnostics?.packetApplied).toBe(true);
    }, 15000);

    it('falls back to legacy MCP when the requested source is unsupported by the simple backend', async () => {
        vi.stubGlobal('fetch', vi.fn());
        normalizeAiLegalSearchPlanWithDiagnostics.mockReturnValue({
            plan: { searchQuery: 'uyap plani' },
            planDiagnostics: { provided: true },
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [
                {
                    id: 'uyap-1',
                    source: 'uyap',
                    daire: 'Istanbul BAM',
                    title: 'Istinaf karari',
                },
            ],
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'uyap',
                keyword: 'istinaf sure asimi',
                rawQuery: 'istinaf sure asimi',
                filters: { searchArea: 'bam' },
                aiSearchPlan: { searchQuery: 'eski plan' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(searchLegalDecisionsViaMcp).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp.mock.calls[0][0].aiSearchPlan).toMatchObject({
            searchQuery: 'uyap plani',
        });
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('legacy_mcp');
        expect(res.payload?.retrievalDiagnostics?.fallbackUsed).toBe(true);
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('unsupported_source');
        expect(res.payload?.planDiagnostics?.provided).toBe(true);
    });

    it('falls back to legacy MCP when simple results are low quality and procedural-biased', async () => {
        const fetchMock = vi.fn().mockImplementation((url) => {
            const normalizedUrl = String(url || '');
            if (normalizedUrl.includes('searchDocuments')) {
                return Promise.resolve(createJsonResponse({
                    data: {
                        emsalKararList: [
                            {
                                documentId: '998877',
                                itemType: { name: 'YARGITAYKARARI', description: 'Yargitay Karari' },
                                birimAdi: '12. Hukuk Dairesi',
                                esasNo: '2024/90',
                                kararNo: '2025/17',
                                kararTarihiStr: '12.02.2025',
                            },
                        ],
                        total: 1,
                    },
                }));
            }

            if (normalizedUrl.includes('getDocumentContent')) {
                return Promise.resolve(createJsonResponse({
                    data: {
                        content: Buffer.from('Temyiz isteminin reddi, usulden ret, gorev ve yetki yonunden inceleme ile karar kaldirma nedenleri tartisilmaktadir.', 'utf-8').toString('base64'),
                        mimeType: 'text/plain',
                    },
                }));
            }

            throw new Error(`Unexpected fetch url: ${normalizedUrl}`);
        });
        vi.stubGlobal('fetch', fetchMock);
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [
                {
                    id: 'legacy-2',
                    source: 'yargitay',
                    daire: '1. Hukuk Dairesi',
                    title: 'Legacy substantive karar',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'legacy_mcp',
            },
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'tapu iptali ve tescil muris muvazaasi',
                rawQuery: 'Tapu iptali ve tescil ile muris muvazaasi davasinda tasinmaz devrinin muvazaali oldugu ileri surulmektedir.',
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(searchLegalDecisionsViaMcp).toHaveBeenCalledTimes(1);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('legacy_mcp');
        expect(['quality_gate_low', 'simple_no_results']).toContain(res.payload?.retrievalDiagnostics?.fallbackReason);
        if (res.payload?.retrievalDiagnostics?.fallbackReason === 'quality_gate_low') {
            expect(res.payload?.retrievalDiagnostics?.simpleQualityScore).toBeLessThan(80);
            expect(res.payload?.retrievalDiagnostics?.qualityWarnings).toEqual(expect.arrayContaining(['procedural_bias']));
        }
    }, 15000);

    it('returns simple results as best effort when legacy fallback has no results', async () => {
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [
                {
                    documentId: 'simple-low-quality',
                    source: 'yargitay',
                    title: 'Simple low quality karar',
                    daire: '3. Hukuk Dairesi',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                sourceCoverageStatus: 'ok',
                contentRerankApplied: true,
                simpleQualityScore: 40,
                qualityWarnings: ['procedural_bias'],
                finalMatchedCount: 1,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [],
            retrievalDiagnostics: {
                backendMode: 'legacy_mcp',
                zeroResultReason: 'no_candidates',
            },
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'ayipli mal bedel iadesi',
                rawQuery: 'Ayipli mal, secimlik haklar, bedel iadesi ve ucretsiz onarim',
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp).toHaveBeenCalledTimes(1);
        expect(res.payload?.results).toHaveLength(1);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('simple_bedesten');
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('quality_gate_low_legacy_no_results');
        expect(res.payload?.retrievalDiagnostics?.simpleQualityScore).toBe(40);
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('uses MCP semantic fallback when packet-driven long text simple results are low quality', async () => {
        vi.stubEnv('LEGAL_DOCUMENT_SEMANTIC_FALLBACK_FORCE', '1');
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [
                {
                    documentId: 'packet-simple-low-quality',
                    source: 'yargitay',
                    title: 'Packet simple karar',
                    daire: '10. Hukuk Dairesi',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                primaryDomain: 'is_hukuku',
                selectedBirimAdi: 'H10',
                sourceCoverageStatus: 'ok',
                contentRerankApplied: true,
                simpleQualityScore: 40,
                qualityWarnings: ['low_fact_pattern_score'],
                packetApplied: true,
                finalMatchedCount: 1,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [{ id: 'semantic-mcp-result', source: 'yargitay', title: 'MCP semantic sonuc' }],
            retrievalDiagnostics: {
                backendMode: 'legacy_mcp',
                semanticUsed: true,
                semanticResultCount: 1,
            },
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'is kazasi sgk rucu',
                rawQuery: 'Is kazasi, SGK rucu alacagi ve kusur orani',
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
                legalSearchPacket: {
                    primaryDomain: 'is_hukuku',
                    caseType: 'is_hukuku_is_kazasi_sgk',
                    queryMode: 'long_fact',
                    coreIssue: 'Is kazasi nedeniyle SGK rucu alacagi ve kusur orani',
                    requiredConcepts: ['is kazasi', 'sgk', 'rucu'],
                    supportConcepts: ['kusur orani'],
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp.mock.calls[0][0].aiSearchPlan).toMatchObject({
            queryMode: 'long_fact',
            semanticQuery: expect.stringContaining('Is kazasi nedeniyle SGK rucu alacagi'),
        });
        expect(searchLegalDecisionsViaMcp.mock.calls[0][0].aiSearchPlan.initialKeyword).toContain('is kazasi');
        expect(searchLegalDecisionsViaMcp.mock.calls[0][0].aiSearchPlan.initialKeyword).toContain('sgk');
        expect(searchLegalDecisionsViaMcp.mock.calls[0][0].aiSearchPlan.initialKeyword).toContain('rucu');
        expect(res.payload?.results).toHaveLength(1);
        expect(res.payload?.results[0].id).toBe('semantic-mcp-result');
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('quality_gate_low');
        expect(res.payload?.retrievalDiagnostics?.semanticUsed).toBe(true);
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('keeps packet-driven long text simple results instead of broad legacy fallback by default', async () => {
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [
                {
                    documentId: 'simple-low-quality',
                    source: 'yargitay',
                    title: 'Simple karar',
                    daire: '9. Hukuk Dairesi',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                primaryDomain: 'is_hukuku',
                selectedBirimAdi: 'H9',
                sourceCoverageStatus: 'ok',
                contentRerankApplied: true,
                simpleQualityScore: 40,
                qualityWarnings: ['low_fact_pattern_score'],
                packetApplied: true,
                finalMatchedCount: 1,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [{ id: 'legacy-should-not-run', source: 'yargitay', title: 'Legacy sonuc' }],
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: '',
                rawQuery: 'Davaci isci performans dusuklugu nedeniyle fesih, ise iade ve gecersiz fesih istemektedir.',
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
                legalSearchPacket: {
                    primaryDomain: 'is_hukuku',
                    caseType: 'is_hukuku_ise_iade_performans',
                    queryMode: 'long_fact',
                    coreIssue: 'Ise iade performans dusuklugu ve gecersiz fesih',
                    requiredConcepts: ['ise iade', 'gecersiz fesih', 'performans dusuklugu'],
                    supportConcepts: ['savunma alinmadan fesih'],
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.payload?.results?.[0]?.documentId).toBe('simple-low-quality');
        expect(res.payload?.retrievalDiagnostics?.fallbackUsed).toBe(false);
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('quality_gate_low_packet_best_effort');
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('treats queryMode-only long_fact packets as document-driven and skips broad fallback', async () => {
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [
                {
                    documentId: 'query-mode-only-simple',
                    source: 'yargitay',
                    title: 'Query mode simple karar',
                    daire: '9. Hukuk Dairesi',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                primaryDomain: 'is_hukuku',
                sourceCoverageStatus: 'ok',
                contentRerankApplied: true,
                simpleQualityScore: 40,
                packetApplied: true,
                finalMatchedCount: 1,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [{ id: 'legacy-should-not-run' }],
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: '',
                rawQuery: 'Davaci isci performans dusuklugu gerekcesiyle is sozlesmesinin feshedildigini ve ise iade istedigini uzun sekilde anlatmaktadir.',
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
                legalSearchPacket: { queryMode: 'long_fact' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.payload?.results?.[0]?.documentId).toBe('query-mode-only-simple');
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('quality_gate_low_packet_best_effort');
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('treats long pro raw text as document-driven even without a packet', async () => {
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [
                {
                    documentId: 'long-raw-simple',
                    source: 'yargitay',
                    title: 'Long raw simple karar',
                    daire: '9. Hukuk Dairesi',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                primaryDomain: 'is_hukuku',
                sourceCoverageStatus: 'ok',
                contentRerankApplied: true,
                simpleQualityScore: 40,
                finalMatchedCount: 1,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [{ id: 'legacy-should-not-run' }],
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const longRawQuery = Array.from({ length: 18 }, () =>
            'Davaci isci performans dusuklugu gerekcesiyle is sozlesmesinin feshedildigini, feshin gecersiz oldugunu, savunma alinmadan fesih yapildigini ve ise iade talep ettigini anlatmaktadir.'
        ).join(' ');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: '',
                rawQuery: longRawQuery,
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.payload?.results?.[0]?.documentId).toBe('long-raw-simple');
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('quality_gate_low_packet_best_effort');
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('does not wait for legacy fallback when packet-driven simple search has no candidates', async () => {
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                primaryDomain: 'anayasa',
                sourceCoverageStatus: 'no_candidates',
                zeroResultReason: 'no_candidates',
                packetApplied: true,
                finalMatchedCount: 0,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({ results: [{ id: 'legacy-should-not-run' }] });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'anayasa norm denetimi',
                rawQuery: 'Anayasaya aykirilik itirazi, norm denetimi, esitlik ve belirlilik ilkesi',
                searchMode: 'pro',
                filters: { searchArea: 'anayasa' },
                legalSearchPacket: {
                    primaryDomain: 'anayasa',
                    caseType: 'anayasa_norm_denetimi',
                    requiredConcepts: ['anayasaya aykirilik', 'norm denetimi'],
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.payload?.results).toEqual([]);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('simple_bedesten');
        expect(res.payload?.retrievalDiagnostics?.primaryDomain).toBe('anayasa');
        expect(res.payload?.retrievalDiagnostics?.zeroResultReason).toBe('no_candidates');
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('tries one extra query variant in pro mode before falling back to legacy', async () => {
        const fetchMock = vi.fn().mockImplementation(() => createJsonResponse({ data: { emsalKararList: [], total: 0 } }));
        vi.stubGlobal('fetch', fetchMock);
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [
                {
                    id: 'legacy-1',
                    source: 'yargitay',
                    daire: '11. Hukuk Dairesi',
                    title: 'Legacy karar',
                },
            ],
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: '',
                rawQuery: 'Müvekkil şirket alacağını tahsil edemediği için sözleşmeye aykırılık ve ticari temerrüt nedeniyle tazminat talep etmektedir.',
                searchMode: 'pro',
                filters: { searchArea: 'hukuk' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(searchLegalDecisionsViaMcp).toHaveBeenCalledTimes(1);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('legacy_mcp');
        expect(res.payload?.retrievalDiagnostics?.fallbackUsed).toBe(true);
        expect(res.payload?.retrievalDiagnostics?.fallbackReason).toBe('simple_no_results');
        expect(res.payload?.retrievalDiagnostics?.queryVariants?.length).toBeGreaterThanOrEqual(4);
    }, 15000);

    it('does not fall back to legacy MCP when simple search is aborted', async () => {
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            const abortError = Object.assign(new Error('REQUEST_ABORTED'), {
                code: 'REQUEST_ABORTED' as const,
            });
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: vi.fn().mockRejectedValue(abortError),
            };
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'uyusturucu madde ticareti tck 188',
                rawQuery: 'uyusturucu madde ticareti tck 188',
                filters: { searchArea: 'ceza' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.payload).toBeNull();
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('does not abort the request when req close fires before the response is written', async () => {
        let resolveSimpleSearch: ((value: any) => void) | null = null;

        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: vi.fn().mockImplementation(
                    () =>
                        new Promise((resolve) => {
                            resolveSimpleSearch = resolve;
                        })
                ),
            };
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = Object.assign(new EventEmitter(), {
            method: 'POST',
            headers: {},
            aborted: false,
            body: {
                source: 'all',
                keyword: 'uyusturucu madde ticareti tck 188',
                rawQuery: 'uyusturucu madde ticareti tck 188',
                filters: { searchArea: 'ceza' },
            },
        });
        const res = Object.assign(new EventEmitter(), createRes());

        const pending = handler(req as any, res as any);
        req.emit('close');

        expect(resolveSimpleSearch).not.toBeNull();
        resolveSimpleSearch?.({
            results: [
                {
                    documentId: 'http-1',
                    source: 'yargitay',
                    title: '20. Ceza Dairesi karari',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                fallbackUsed: false,
                zeroResultReason: null,
            },
        });

        await pending;

        expect(res.statusCode).toBe(200);
        expect(res.payload?.results).toHaveLength(1);
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });

    it('can use MCP as the primary backend when configured', async () => {
        vi.stubEnv('LEGAL_PRIMARY_BACKEND', 'mcp');
        vi.stubGlobal('fetch', vi.fn());
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [
                {
                    id: 'mcp-1',
                    source: 'yargitay',
                    daire: '11. Hukuk Dairesi',
                    title: 'MCP ana sonuc',
                },
            ],
            retrievalDiagnostics: {
                finalMatchedCount: 1,
            },
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'anonim sirket genel kurul iptali',
                rawQuery: 'Anonim sirket genel kurul kararinin iptali ve bilgi alma hakkinin ihlali tartisilmaktadir.',
                filters: { searchArea: 'hukuk' },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(searchLegalDecisionsViaMcp).toHaveBeenCalledTimes(1);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('mcp_primary');
        expect(res.payload?.retrievalDiagnostics?.fallbackUsed).toBe(false);
        expect(res.payload?.results).toHaveLength(1);
    });

    it('uses simple Bedesten before MCP for mcp-primary hybrid packet searches', async () => {
        vi.stubEnv('LEGAL_PRIMARY_BACKEND', 'mcp');
        const simpleSearch = vi.fn().mockResolvedValue({
            results: [
                {
                    documentId: 'simple-primary',
                    source: 'yargitay',
                    title: 'Simple primary karar',
                    daire: '9. Hukuk Dairesi',
                },
            ],
            retrievalDiagnostics: {
                backendMode: 'simple_bedesten',
                provider: 'http',
                sourceCoverageStatus: 'ok',
                contentRerankApplied: true,
                simpleQualityScore: 100,
                packetApplied: true,
                finalMatchedCount: 1,
            },
        });
        vi.doMock('../lib/legal/simpleBedestenService.js', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../lib/legal/simpleBedestenService.js')>();
            return {
                ...actual,
                supportsSimpleBedestenSearch: vi.fn(() => true),
                searchLegalDecisionsViaSimpleBedesten: simpleSearch,
            };
        });
        searchLegalDecisionsViaMcp.mockResolvedValue({
            results: [
                {
                    id: 'mcp-should-not-run',
                    source: 'yargitay',
                    title: 'MCP sonuc',
                },
            ],
        });

        const { default: handler } = await import('../backend/legal/search-decisions.js');
        const req = {
            method: 'POST',
            headers: {},
            body: {
                source: 'all',
                keyword: 'fazla mesai puantaj bordro',
                rawQuery: 'Fazla mesai ucreti, puantaj kayitlari, bordro ihtirazi kayit',
                searchMode: 'pro',
                retrievalMode: 'hybrid',
                filters: { searchArea: 'hukuk' },
                legalSearchPacket: {
                    primaryDomain: 'is_hukuku',
                    caseType: 'is_hukuku_fazla_mesai',
                    preferredSource: 'yargitay',
                    preferredBirimCodes: ['H9'],
                    requiredConcepts: ['fazla mesai', 'puantaj'],
                },
            },
        };
        const res = createRes();

        await handler(req as any, res as any);

        expect(simpleSearch).toHaveBeenCalledTimes(1);
        expect(simpleSearch.mock.calls[0][0]).toMatchObject({
            searchMode: 'pro',
            hybridFastMode: true,
            userRole: '',
        });
        expect(searchLegalDecisionsViaMcp).not.toHaveBeenCalled();
        expect(res.payload?.results).toHaveLength(1);
        expect(res.payload?.retrievalDiagnostics?.backendMode).toBe('simple_bedesten');
        expect(res.payload?.retrievalDiagnostics?.fallbackUsed).toBe(false);
        vi.doUnmock('../lib/legal/simpleBedestenService.js');
    });
});
