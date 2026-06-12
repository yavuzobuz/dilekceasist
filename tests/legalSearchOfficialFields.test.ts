import { describe, expect, it } from 'vitest';
import { buildLegalSearchInputs, inferUserRoleFromLegalSearchText } from '../src/utils/legalSearch';
import * as packetAdapter from '../lib/legal/legal-search-packet-adapter.js';
import { UserRole } from '../types';

const normalizeExplicitLegalSearchPacket = packetAdapter.normalizeExplicitLegalSearchPacket as (
    value: unknown,
) => any;

describe('official legal search fields', () => {
    it('keeps source official metadata fields in the frontend search packet', () => {
        const { legalSearchPacket, rawQuery } = buildLegalSearchInputs({
            legalSearchPacket: {
                preferredSource: 'yargitay',
                primaryDomain: 'ceza',
                coreIssue: 'TCK 43 zincirleme suc uygulanamaz',
                searchSeedText: 'TCK 43 zincirleme suc tek eylem uyusturucu',
                officialFields: {
                    chamber: '10. Ceza Dairesi',
                    esasNo: '2024/1234',
                    kararNo: '2025/5678',
                    legislationNo: '5237',
                    legislationName: 'TCK',
                    article: '43/1',
                    mustInclude: ['zincirleme suc', 'tek eylem', 'uyusturucu madde ticareti'],
                    mustExclude: ['hassas terazi yoklugu'],
                },
            },
        });

        expect(legalSearchPacket?.officialFields).toMatchObject({
            chamber: '10. Ceza Dairesi',
            esasNo: '2024/1234',
            kararNo: '2025/5678',
            legislationNo: '5237',
            legislationName: 'TCK',
            article: '43/1',
            mustInclude: ['zincirleme suc', 'tek eylem', 'uyusturucu madde ticareti'],
            mustExclude: ['hassas terazi yoklugu'],
        });
        expect(rawQuery).toContain('TCK 43');
    });

    it('normalizes official fields on the backend contract', () => {
        const packet = normalizeExplicitLegalSearchPacket({
            preferredSource: 'danistay',
            officialFields: {
                chamber: 'Vergi Dava Daireleri Kurulu',
                dateFrom: '2024-01-01',
                dateTo: '2025-12-31',
                legislationNo: '213',
                legislationName: 'VUK',
                article: '359',
                anyInclude: ['sahte fatura', 'muhteviyati itibariyla yaniltici belge'],
                mustExclude: ['usulden ret'],
            },
        });

        expect(packet?.officialFields).toMatchObject({
            chamber: 'Vergi Dava Daireleri Kurulu',
            dateFrom: '2024-01-01',
            dateTo: '2025-12-31',
            legislationNo: '213',
            legislationName: 'VUK',
            article: '359',
            anyInclude: ['sahte fatura', 'muhteviyati itibariyla yaniltici belge'],
            mustExclude: ['usulden ret'],
        });
    });

    it('adds defense-oriented outcome concepts to criminal search inputs for Sanik role', () => {
        const { rawQuery, keyword } = buildLegalSearchInputs({
            queryInput: 'TCK 188 kapsaminda uyusturucu satisi, paketleme ve ele gecirilen madde miktari',
            userRole: UserRole.Sanik,
            legalSearchPacket: {
                preferredSource: 'yargitay',
                primaryDomain: 'ceza',
                caseType: 'ceza_uyusturucu_ticaret',
                coreIssue: 'Uyusturucu madde ticaretinde paketleme ve miktar delillerinin degerlendirilmesi',
                requiredConcepts: ['TCK 188', 'uyusturucu madde ticareti'],
                evidenceConcepts: ['paketleme', 'ele gecirilen madde miktari'],
                searchSeedText: 'TCK 188 uyusturucu madde ticareti paketleme',
                queryMode: 'long_fact',
            },
        });

        const haystack = `${rawQuery} ${keyword}`.toLocaleLowerCase('tr-TR');
        expect(haystack).toContain('tck 188');
        expect(haystack).toContain('paketleme');
        expect(haystack).toContain('ticaret kasti ispatlanamadi');
        expect(haystack).toContain('supheden sanik yararlanir');
    });

    it('does not inject TCK 191 possession-defense terms into neutral TCK 188 evidence searches', () => {
        const { rawQuery, keyword, legalSearchPacket } = buildLegalSearchInputs({
            queryInput: 'Uyusturucu madde ticareti, fiziki takip, hassas terazi, kullanici tanik beyani',
            legalSearchPacket: {
                preferredSource: 'yargitay',
                primaryDomain: 'ceza',
                caseType: 'ceza_uyusturucu_ticaret',
                coreIssue: 'Uyusturucu madde ticaretinde fiziki takip ve hassas terazi delillerinin degerlendirilmesi',
                requiredConcepts: ['TCK 188', 'uyusturucu madde ticareti'],
                supportConcepts: ['ticaret kasti', 'paketleme', 'hassas terazi'],
                searchSeedText: 'TCK 188 uyusturucu madde ticareti fiziki takip hassas terazi',
                queryMode: 'long_fact',
            },
        });

        const haystack = [
            rawQuery,
            keyword,
            legalSearchPacket?.searchSeedText,
            ...(legalSearchPacket?.supportConcepts || []),
            ...((legalSearchPacket?.searchVariants || []).map((item) => item.query)),
        ].join(' ').toLocaleLowerCase('tr-TR');

        expect(haystack).toContain('tck 188');
        expect(haystack).toContain('hassas terazi');
        expect(haystack).not.toContain('tck 191');
        expect(haystack).not.toContain('kullanmak icin bulundurma');
        expect(haystack).not.toContain('kisisel kullanim siniri');
    });

    it('keeps long document context in rawQuery so semantic concepts are not lost', () => {
        const longContext = [
            `Sorgu: Bu dosya, sanik Volkan Polat hakkinda uyusturucu madde ticareti iddiasina iliskindir. ${'genel dosya anlatimi '.repeat(40)}`,
            'Hukuki meseleler: TCK 188/3 ile TCK 191 kullanmak icin bulundurma ayrimi, TCK 43/1 zincirleme suc ve tek eylem tartismasi.',
            'Savunma: ticaret kasti ispatlanamadi, tanik beyanlari celiskili, adli tip raporu ve eksik inceleme sorunu var.',
        ].join('\n\n');

        const { rawQuery, keyword } = buildLegalSearchInputs({
            queryInput: longContext,
        });

        expect(rawQuery.length).toBeGreaterThan(180);
        expect(rawQuery).toContain('TCK 191');
        expect(rawQuery).toContain('TCK 43/1');
        expect(rawQuery).toContain('eksik inceleme');
        expect(keyword).toContain('uyusturucu');
    });

    it('infers Sanik role from criminal defense document context', () => {
        const inferred = inferUserRoleFromLegalSearchText(
            'Elazig Agir Ceza mahkumiyet karari. Sanik savunmasinda TCK 188 ticaret kasti ispatlanamadi ve TCK 191 uygulanmali demektedir.'
        );

        expect(inferred).toBe(UserRole.Sanik);
    });
});
