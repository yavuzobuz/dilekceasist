import { describe, expect, it } from 'vitest';
import * as mcpModule from '../lib/legal/mcpLegalSearch.js';

const {
    buildSourceSpecificFilters,
    buildOfficialStrategyContextText,
    buildAiInitialKeywordQuery,
    buildPrioritySearchClauses,
    resolveNoVerifiedContentRerankResult,
    resolveVerifiedContentRerankResult,
} = mcpModule.__testables as any;

describe('mcp legal search routing safeguards', () => {
    it('rejects AI-provided chamber codes and does not fall back to manual chambers', () => {
        const filters = buildSourceSpecificFilters({
            source: 'yargitay',
            aiSearchPlan: {
                primaryDomain: 'ceza',
                optionalBirimCodes: ['H10', 'H20'],
            },
        });

        expect(filters).toEqual({});
    });

    it('does not reorder AI chamber hints into drug-case fallback chambers', () => {
        const filters = buildSourceSpecificFilters({
            source: 'yargitay',
            aiSearchPlan: {
                primaryDomain: 'ceza',
                optionalBirimCodes: ['CGK', 'C10'],
                searchQuery: 'uyusturucu madde ticareti kullanmak icin bulundurma ticaret kasti',
            },
        });

        expect(filters).toEqual({});
    });

    it('prepends a possession-defense Bedesten clause for drug trade intent disputes', () => {
        const clauses = buildPrioritySearchClauses({
            original: 'Evde bulunan uyusturucu maddelerin ve kullanici tanik beyanlarinin ticari kastin ispatina yeterli olmadigi, eylemin kullanma sucu kapsaminda kaldigi.',
            primaryDomainId: 'ceza',
            matchedProfileIds: ['ceza'],
            aiPlan: {
                primaryDomain: 'ceza',
                searchQuery: 'tck 188 191 suc vasfi ticari',
            },
        });

        expect(clauses[0]).toContain('kullanmak icin bulundurma');
        expect(clauses[0]).toContain('kisisel kullanim');
    });

    it('does not create possession-defense priority clauses for generic TCK 188 trade evidence', () => {
        const clauses = buildPrioritySearchClauses({
            original: 'TCK 188 kapsaminda uyusturucu satisi, paketleme ve ele gecirilen madde miktari tartisiliyor.',
            primaryDomainId: 'ceza',
            matchedProfileIds: ['ceza'],
            aiPlan: {
                primaryDomain: 'ceza',
                searchQuery: 'uyusturucu madde ticareti',
                searchClauses: [
                    'uyusturucu madde ticareti kullanmak icin bulundurma kisisel kullanim',
                ],
            },
        });

        expect(clauses.join(' ')).not.toMatch(/kullanmak icin bulundurma|kisisel kullanim|tck 191/);
    });

    it('uses concept anchors instead of opening fact prose for long-document initial keyword', () => {
        const keyword = buildAiInitialKeywordQuery({
            query: 'Arsa sahibi ile yuklenici arasinda arsa payi karsiligi insaat sozlesmesi yapilmis, yuklenici bagimsiz bolumleri sozlesmedeki teslim tarihinde tamamlamamistir.',
            aiPlan: {
                queryMode: 'long_fact',
                initialKeyword: 'arsa sahibi ile yuklenici arasinda arsa payi karsiligi i',
                retrievalConcepts: ['arsa payi karsiligi insaat', 'yuklenici temerrudu'],
                requiredConcepts: ['gecikme tazminati', 'eksik ifa'],
                supportConcepts: ['ayipli is'],
            },
        });

        expect(keyword).toContain('arsa payi karsiligi insaat');
        expect(keyword).toContain('yuklenici temerrudu');
        expect(keyword).not.toContain('arsa sahibi ile yuklenici');
    });

    it('prefers concept anchors when query mode is missing but initial keyword is long prose', () => {
        const keyword = buildAiInitialKeywordQuery({
            query: 'Tuketici ikinci el olarak satin aldigi aracin kisa sure sonra motor arizasi verdigini anlatmistir.',
            aiPlan: {
                initialKeyword: 'tuketici ikinci el olarak satin aldigi aracin kisa sure',
                searchClauses: ['ayipli arac gizli ayip bedel iadesi'],
            },
        });

        expect(keyword).toContain('ayipli arac');
        expect(keyword).toContain('gizli ayip');
        expect(keyword).not.toContain('tuketici ikinci el');
    });

    it('uses extracted legal phrases before long prose when plan concepts are absent', () => {
        const keyword = buildAiInitialKeywordQuery({
            query: 'Tuketici ikinci el olarak satin aldigi aracin kisa sure sonra motor arizasi verdigini anlatmistir.',
            aiPlan: {
                initialKeyword: 'tuketici ikinci el olarak satin aldigi aracin kisa sure',
            },
            aiExtractedPhrases: ['ayipli arac', 'gizli ayip', 'bedel iadesi'],
        });

        expect(keyword).toBe('ayipli arac');
    });

    it('keeps candidate decisions when content rerank finds no strong verified match', () => {
        const results = [
            {
                title: '10. Ceza Dairesi',
                documentId: 'doc-1',
                snippet: '',
                ozet: '',
            },
        ];
        const rerankMap = new Map([
            [
                'doc-1',
                {
                    snippet: 'TCK 43 zincirleme suc ve uyusturucu madde ticareti tartisilmistir.',
                    matchHighlights: ['TCK 43'],
                    matchedImportantConcepts: ['zincirleme suc'],
                },
            ],
        ]);

        const reranked = resolveNoVerifiedContentRerankResult({
            areaFilteredResults: results,
            rerankMap,
        });

        expect(reranked.zeroResultReason).toBeNull();
        expect(reranked.results).toHaveLength(1);
        expect(reranked.results[0].snippet).toContain('TCK 43');
    });

    it('keeps related candidate decisions when content rerank verifies too few results', () => {
        const results = [
            { title: 'verified decision', documentId: 'doc-1', relevanceScore: 96 },
            { title: 'candidate decision A', documentId: 'doc-2', relevanceScore: 88 },
            { title: 'candidate decision B', documentId: 'doc-3', relevanceScore: 82 },
        ];
        const rerankMap = new Map([
            ['doc-1', { hasHit: true }],
            ['doc-2', { hasHit: false }],
            ['doc-3', { hasHit: false }],
        ]);

        const reranked = resolveVerifiedContentRerankResult({
            updatedResults: results,
            rerankMap,
            limit: 10,
        });

        expect(reranked).toHaveLength(3);
        expect(reranked.map((item: any) => item.documentId)).toEqual(['doc-1', 'doc-2', 'doc-3']);
    });

    it('uses verified-only decisions once enough full-text matches exist', () => {
        const results = [
            { title: 'verified decision A', documentId: 'doc-1', relevanceScore: 96 },
            { title: 'verified decision B', documentId: 'doc-2', relevanceScore: 90 },
            { title: 'verified decision C', documentId: 'doc-3', relevanceScore: 84 },
            { title: 'candidate decision', documentId: 'doc-4', relevanceScore: 80 },
        ];
        const rerankMap = new Map([
            ['doc-1', { hasHit: true }],
            ['doc-2', { hasHit: true }],
            ['doc-3', { hasHit: true }],
            ['doc-4', { hasHit: false }],
        ]);

        const reranked = resolveVerifiedContentRerankResult({
            updatedResults: results,
            rerankMap,
            limit: 10,
        });

        expect(reranked.map((item: any) => item.documentId)).toEqual(['doc-1', 'doc-2', 'doc-3']);
    });

    it('keeps original keyword and AI clauses available for official strategy inference', () => {
        const text = buildOfficialStrategyContextText({
            fullQuery: 'ayni gun ikamette birden fazla kisiye uyusturucu verme',
            keyword: 'kullanici tanik materyal benzerligi zincirleme suc',
            query: 'kullanici tanik materyal',
            aiPlan: {
                candidateQueries: ['uyusturucu madde ticareti tck 43 materyal'],
                searchClauses: ['5237 188/3 43/1'],
            },
        });

        expect(text).toContain('birden fazla kisiye');
        expect(text).toContain('zincirleme suc');
        expect(text).toContain('tck 43');
    });
});
