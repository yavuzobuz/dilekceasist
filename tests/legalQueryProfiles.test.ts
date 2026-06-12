// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck
import { describe, expect, it } from 'vitest';
import { __testables, buildLegalQueryProfile } from '../lib/legal/legal-query-profiles.js';

describe('legal query profiles', () => {
    it('builds a generated profile from statutes, packet concepts and facts', () => {
        const profile = buildLegalQueryProfile({
            primaryDomain: 'ceza',
            rawText: [
                'Sanik hakkinda TCK 188 uyusturucu madde ticareti isnadi var.',
                'Fiziki takip, tanik beyanlari ve paketleme materyali tartisiliyor.',
                'Savunma ticaret kastinin ispatlanamadigini belirtiyor.',
            ].join(' '),
            packet: {
                requiredConcepts: ['uyusturucu madde ticareti', 'ticaret kasti'],
                supportConcepts: ['fiziki takip', 'tanik beyanlari'],
            },
            userRole: 'Sanik',
        });

        const haystack = [
            ...profile.coreConcepts,
            ...profile.supportConcepts,
            ...profile.queryVariants,
            profile.semanticQuery,
        ].join(' ').toLocaleLowerCase('tr-TR');

        expect(profile.id).toBe('generated_ceza');
        expect(profile.diagnostics.manualProfile).toBe(false);
        expect(profile.roleTarget).toBe('defense');
        expect(profile.statuteRefs).toContain('tck 188');
        expect(haystack).toContain('uyusturucu madde ticareti');
        expect(haystack).toContain('ticaret kasti');
        expect(haystack).toContain('supheden sanik yararlanir');
    });

    it('uses role-aware outcome terms without creating static case profiles', () => {
        const claimantProfile = buildLegalQueryProfile({
            primaryDomain: 'icra',
            rawText: 'Davaci alacakli itirazin iptali ve icra inkar tazminati talep ediyor.',
            packet: {
                requiredConcepts: ['itirazin iptali', 'I I K 67'],
                supportConcepts: ['cari hesap alacagi', 'fatura'],
            },
            userRole: 'Davaci',
        });

        const respondentProfile = buildLegalQueryProfile({
            primaryDomain: 'icra',
            rawText: 'Davalı borclu takip konusu borca itiraz ediyor.',
            packet: {
                requiredConcepts: ['menfi tespit', 'I I K 72'],
                supportConcepts: ['teminat senedi'],
            },
            userRole: 'Davalı',
        });

        expect(claimantProfile.id).toBe('generated_icra');
        expect(claimantProfile.queryVariants.join(' ').toLocaleLowerCase('tr-TR')).toContain('davanin kabulune');
        expect(respondentProfile.id).toBe('generated_icra');
        expect(respondentProfile.queryVariants.join(' ').toLocaleLowerCase('tr-TR')).toContain('davanin reddine');
        expect(__testables).not.toHaveProperty('QUERY_PROFILES');
    });

    it('keeps criminal complainant roles on claimant side and labor savunma wording neutral', () => {
        const complainantProfile = buildLegalQueryProfile({
            primaryDomain: 'ceza',
            rawText: 'Magdur vekili olarak TCK 105 cinsel taciz sucunda mahkumiyet kararlarini ariyorum.',
            packet: {
                requiredConcepts: ['cinsel taciz', 'TCK 105'],
                supportConcepts: ['magdur beyani'],
            },
            userRole: 'Musteki / Sikayetci',
        });
        const laborProfile = buildLegalQueryProfile({
            primaryDomain: 'is_hukuku',
            rawText: 'Performans dusuklugu nedeniyle fesihte savunma alinmamasi ve objektif kriter bulunmamasi.',
            userRole: '',
        });

        expect(complainantProfile.roleTarget).toBe('claimant');
        expect(complainantProfile.queryVariants.join(' ').toLocaleLowerCase('tr-TR')).toContain('mahkumiyet');
        expect(laborProfile.roleTarget).toBe('neutral');
    });

    it('extracts exact identifiers and keeps them in query variants', () => {
        const profile = buildLegalQueryProfile({
            primaryDomain: 'ticaret',
            rawText: 'Yargitay 11. Hukuk Dairesi E. 2024/1234 K. 2025/987 kararina benzer genel kurul iptali kararlari.',
            packet: {
                requiredConcepts: ['genel kurul karari iptali', 'TTK 445'],
            },
        });

        expect(profile.exactIdentifiers).toEqual(expect.arrayContaining(['e. 2024/1234', 'k. 2025/987']));
        expect(profile.queryVariants.join(' ').toLocaleLowerCase('tr-TR')).toContain('e. 2024/1234');
        expect(profile.queryVariants.join(' ').toLocaleLowerCase('tr-TR')).toContain('ttk 445');
    });

    it('dedupes variants and only emits Bedesten-safe operators', () => {
        const profile = buildLegalQueryProfile({
            primaryDomain: 'borclar',
            rawText: 'Kira tahliye kira tahliye TBK 315 temerrut nedeniyle tahliye.',
            packet: {
                requiredConcepts: ['kira tahliye', 'TBK 315', 'kira tahliye'],
                supportConcepts: ['temerrut', 'ihtar'],
            },
        });

        expect(profile.queryVariants.length).toBe(new Set(profile.queryVariants).size);
        expect(profile.queryVariants.join(' ')).not.toMatch(/[~*?]/);
        expect(profile.bm25Query).toBeTruthy();
        expect(profile.semanticQuery).toContain('borclar emsal karar aramasi');
    });

    it('does not promote negative concepts or repeated phrase chunks into generated queries', () => {
        const profile = buildLegalQueryProfile({
            primaryDomain: 'is_hukuku',
            rawText: 'Fazla mesai ucreti, puantaj kayitlari ve bordroda ihtirazi kayit bulunmasi tartisiliyor.',
            packet: {
                requiredConcepts: ['fazla mesai', 'puantaj kayitlari'],
                supportConcepts: ['bordro', 'ihtirazi kayit'],
                negativeConcepts: ['ceza dairesi', 'kira', 'alacak'],
            },
        });
        const haystack = profile.queryVariants.join(' ').toLocaleLowerCase('tr-TR');

        expect(haystack).toContain('fazla mesai');
        expect(haystack).toContain('puantaj');
        expect(haystack).not.toContain('ceza dairesi');

        const repeated = buildLegalQueryProfile({
            primaryDomain: 'aile',
            rawText: '6284 sayili Kanun kapsaminda uzaklastirma tedbiri ve tedbir ihlali.',
            packet: {
                requiredConcepts: ['6284 sayili kanun 6284 sayili kanun', 'uzaklastirma tedbiri'],
            },
        });

        expect(repeated.queryVariants.join(' ').toLocaleLowerCase('tr-TR')).not.toContain('6284 sayili kanun 6284 sayili kanun');
    });

    it('infers TBK 315 from rent nonpayment facts without a skill packet', () => {
        const profile = buildLegalQueryProfile({
            primaryDomain: 'borclar',
            rawText: 'Kiraci kira bedelini odemiyor, temerrut nedeniyle tahliye istiyorum.',
        });

        const haystack = [
            ...profile.statuteRefs,
            ...profile.queryVariants,
            profile.bm25Query,
        ].join(' ').toLocaleLowerCase('tr-TR');

        expect(profile.diagnostics.manualProfile).toBe(false);
        expect(profile.diagnostics.inferredStatuteRefCount).toBeGreaterThan(0);
        expect(haystack).toContain('tbk 315');
        expect(haystack).not.toContain('tbk 350');
    });

    it('generates phrases from raw text when packet concepts are missing', () => {
        const profile = buildLegalQueryProfile({
            rawText: 'Belediye encumeni tarafindan ruhsatsiz yapi nedeniyle imar para cezasi ve yikim karari uygulanmis.',
        });

        const haystack = profile.queryVariants.join(' ').toLocaleLowerCase('tr-TR');
        expect(profile.primaryDomain).toBe('idare');
        expect(profile.sourcePolicy).toBe('danistay');
        expect(haystack).toMatch(/imar|ruhsatsiz|yikim|cezasi/);
    });

    it('keeps raw legal concepts in generated profiles without manual domain or chamber rules', () => {
        const cases = [
            {
                primaryDomain: 'borclar',
                rawText: 'Eser sozlesmesi kapsaminda ayipli is ve eksik is nedeniyle bedel indirimi ve onarim gideri talep ediliyor.',
                expected: ['eser sozlesmesi', 'ayipli is', 'eksik is', 'bedel indirimi'],
            },
            {
                primaryDomain: 'borclar',
                rawText: 'Kat karsiligi insaat sozlesmesinde yuklenici gec teslim yapti, arsa sahibi gecikme tazminati ve eksik imalat bedeli istiyor.',
                expected: ['arsa payi karsiligi insaat', 'gecikme tazminati', 'eksik imalat'],
            },
            {
                primaryDomain: 'ceza',
                rawText: 'TCK 105 cinsel taciz sucu, magdur beyani ve dijital mesaj delili tartisiliyor.',
                expected: ['tck 105', 'cinsel taciz', 'magdur beyani'],
            },
            {
                primaryDomain: 'is_hukuku',
                rawText: 'Ise iade davasinda performans dusuklugu gerekcesiyle savunma alinmadan fesih ve feshin gecersizligi.',
                expected: ['ise iade', 'gecersiz fesih', 'performans dusuklugu'],
            },
            {
                primaryDomain: 'idare',
                rawText: '657 sayili Kanun kapsaminda memura disiplin cezasi verildi, savunma hakki ve olcululuk tartisiliyor.',
                expected: ['657', 'disiplin cezasi', 'savunma hakki'],
            },
            {
                primaryDomain: 'vergi',
                rawText: 'Gumruk kiymeti royalti odemesi ithalat vergileri ve 4458 sayili Gumruk Kanunu tartisiliyor.',
                expected: ['gumruk kiymeti', 'royalti odemesi', '4458 sayili gumruk kanunu'],
            },
            {
                primaryDomain: 'anayasa',
                rawText: 'Anayasa norm denetimi, belirlilik ilkesi ve esitlik ilkesine aykirilik iddiasi.',
                expected: ['norm denetimi', 'belirlilik ilkesi', 'esitlik ilkesi'],
            },
        ];

        for (const item of cases) {
            const profile = buildLegalQueryProfile({
                primaryDomain: item.primaryDomain,
                rawText: item.rawText,
            });
            const haystack = [
                ...profile.mustConcepts,
                ...profile.coreConcepts,
                ...profile.supportConcepts,
                ...profile.queryVariants,
                profile.semanticQuery,
            ].join(' ').toLocaleLowerCase('tr-TR');

            expect(profile.diagnostics.manualProfile).toBe(false);
            item.expected.forEach((concept) => {
                expect(haystack).toContain(concept);
            });
        }
    });
});
