// @ts-nocheck
import { describe, expect, it } from 'vitest';
import { resolveLegalSearchContract } from '../lib/legal/legal-search-packet-adapter.js';

describe('golden legal search routing', () => {
    it.each([
        ['borclar_vekalet_eser', 'borclar', 'Arsa payi karsiligi insaat eksik ifa ayipli is gecikme tazminati', ['H6'], []],
        ['vergi_kdv_sahte_fatura', 'vergi', 'Sahte fatura KDV indirimi vergi inceleme raporu vergi ziyai', ['D3'], ['VDDK']],
        ['vergi_gumruk_otv', 'vergi', 'Gumruk kiymeti royalti odemesi ithalat vergileri OTV', ['D7'], ['VDDK']],
        ['ticaret_konkordato_iflas', 'ticaret', 'Konkordato komiseri muhlet karari alacaklilar kurulu tasdik sartlari', ['H6'], ['H23']],
    ])('routes %s to %s without manual chamber forcing', (caseType, primaryDomain, rawText, expectedPrimary, expectedSecondary) => {
        const contract = resolveLegalSearchContract({
            rawText,
            preferredSource: 'all',
            explicitPacket: {
                primaryDomain,
                caseType,
            },
        });

        expect(contract.legalSearchPacket.primaryDomain).toBe(primaryDomain);
        expect(contract.legalSearchPacket.caseType).toBe(caseType);
        expect(contract.routingProfile.routingMode).toBe('semantic_content');
        expect(contract.routingProfile.primaryBirimCodes).toEqual(expectedPrimary);
        expect(contract.routingProfile.secondaryBirimCodes).toEqual(expectedSecondary);
    });

    it('keeps explicit ceza case type in ceza even when Turkish fact text contains takip', () => {
        const contract = resolveLegalSearchContract({
            rawText: 'Uyuşturucu madde ticareti, fiziki takip, hassas terazi, kullanıcı tanık beyanı',
            preferredSource: 'all',
            explicitPacket: {
                caseType: 'ceza_uyusturucu_ticaret',
                queryMode: 'long_fact',
            },
        });

        expect(contract.legalSearchPacket.primaryDomain).toBe('ceza');
        expect(contract.legalSearchPacket.caseType).toBe('ceza_uyusturucu_ticaret');
        expect(contract.legalSearchPacket.requiredConcepts).toContain('TCK 188');
        expect(contract.routingProfile.routingMode).toBe('semantic_content');
        expect(contract.routingProfile.primaryBirimCodes).toEqual(['C10']);
    });

    it('overrides long prose AI initial keyword with packet concept anchors for long facts', () => {
        const contract = resolveLegalSearchContract({
            rawText: 'Tuketici, ikinci el olarak satin aldigi aracin kisa sure sonra motor arizasi verdigini ve aracin ayipli oldugunu ileri surmektedir.',
            preferredSource: 'all',
            explicitPacket: {
                primaryDomain: 'tuketici',
                queryMode: 'long_fact',
                searchSeedText: 'ayipli arac gizli ayip bedel iadesi',
                requiredConcepts: ['ayipli arac', 'gizli ayip', 'bedel iadesi'],
            },
            aiSearchPlan: {
                queryMode: 'long_fact',
                initialKeyword: 'tuketici ikinci el olarak satin aldigi aracin kisa sure',
                searchQuery: 'tuketici ikinci el arac',
            },
        });

        expect(contract.aiSearchPlan.initialKeyword).toContain('ayipli arac');
        expect(contract.aiSearchPlan.initialKeyword).toContain('gizli ayip');
        expect(contract.aiSearchPlan.initialKeyword).not.toContain('tuketici ikinci el');
    });

    it('prefers case type domain over cross-domain skill matches', () => {
        const contract = resolveLegalSearchContract({
            rawText: 'Tapu iptali, muris muvazaası, miras bırakanın gerçek iradesi',
            preferredSource: 'all',
            explicitPacket: {
                caseType: 'gayrimenkul_tapu_muris_muvazaasi',
            },
        });

        expect(contract.legalSearchPacket.primaryDomain).toBe('gayrimenkul');
        expect(contract.legalSearchPacket.caseType).toBe('gayrimenkul_tapu_muris_muvazaasi');
        expect(contract.legalSearchPacket.requiredConcepts).toContain('tapu iptali');
        expect(contract.routingProfile.routingMode).toBe('semantic_content');
        expect(contract.routingProfile.primaryBirimCodes).toEqual(['H1']);
    });
    it('routes tapu-focused muris muvazaasi text to gayrimenkul unless inheritance remedies dominate', () => {
        const contract = resolveLegalSearchContract({
            rawText: [
                'Muris muvazaasi nedeniyle tapu iptali ve tescil talep edilmektedir.',
                'Miras birakanin ikinci esine danisikli satisla mal kacirdigi, gizli bagis iradesi bulundugu ileri surulmektedir.',
                'Metinde bosanma veya nafaka talebi yoktur; katilma alacagi aile hukuku ana sorunu degildir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(contract.legalSearchPacket.primaryDomain).toBe('gayrimenkul');
        expect(contract.legalSearchPacket.caseType).toBe('gayrimenkul_tapu');
        expect(contract.routingProfile.routingMode).toBe('semantic_content');
        expect(contract.routingProfile.primaryBirimCodes).toEqual(['H1']);
    });

    it('keeps cari hesap itirazin iptali out of menfi tespit routing', () => {
        const contract = resolveLegalSearchContract({
            rawText: [
                'Cari hesap alacagi ve faturaya dayali icra takibine yapilan itirazin iptali istenmektedir.',
                'Ticari defterler, sevk irsaliyeleri, mutabakat kayitlari ve icra inkar tazminati tartisilmaktadir.',
                'Menfi tespit veya istirdat talebi bulunmamaktadir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(contract.legalSearchPacket.primaryDomain).toBe('icra');
        expect(contract.legalSearchPacket.caseType).toBe('icra_ticari_itirazin_iptali');
        expect(contract.legalSearchPacket.caseType).not.toBe('icra_menfi_tespit');
        expect(contract.routingProfile.routingMode).toBe('semantic_content');
        expect(contract.routingProfile.primaryBirimCodes).toEqual(['H11']);
    });

    it('keeps imar para cezasi in idare imar routing', () => {
        const contract = resolveLegalSearchContract({
            rawText: '3194 sayili Kanun kapsaminda imar para cezasi, yapi tatil tutanagi, yikim karari, yapi kayit belgesi ve belediye encumeni islemi tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(contract.legalSearchPacket.primaryDomain).toBe('idare');
        expect(contract.legalSearchPacket.caseType).toMatch(/imar/);
        expect(contract.routingProfile.sourcePolicy).toBe('danistay');
        expect(contract.routingProfile.routingMode).toBe('semantic_content');
        expect(contract.routingProfile.primaryBirimCodes).toEqual(['D6']);
    });
});
