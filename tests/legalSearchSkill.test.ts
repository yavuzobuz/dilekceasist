/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck
import { describe, expect, it } from 'vitest';
import { buildSkillBackedSearchPackage } from '../lib/legal/legal-search-skill.js';
import { buildSearchStrategies } from '../lib/legal/legal-strategy-builder.js';
import { resolveLegalSearchContract } from '../lib/legal/legal-search-packet-adapter.js';
import { extractLegalSearchDiagnostics } from '../src/utils/legalSearch';
import { sanitizeLegalInput } from '../lib/legal/legal-text-utils.js';

const expectSemanticOnlyPlan = (plan: any) => {
    expect(plan?.suggestedCourt || '').toBe('');
    expect(Array.isArray(plan?.primaryBirimCodes)).toBe(true);
    expect(Array.isArray(plan?.secondaryBirimCodes)).toBe(true);
    expect(plan?.routingMode).toBe('semantic_content');
};

const expectSemanticOnlyContext = (context: any) => {
    expect(context?.suggestedCourt || '').toBe('');
    expect(Array.isArray(context?.primaryBirimCodes)).toBe(true);
    expect(Array.isArray(context?.secondaryBirimCodes)).toBe(true);
    expect(context?.routingMode).toBe('semantic_content');
};

describe('legal search skill integration', () => {
    it('builds a ceza long_fact skill package for long iddianame-style drug files', async () => {
        const rawText = `
T.C. ELAZIG CUMHURIYET BASSAVCILIGI HAZIRLIK BUROSU
Supheli hakkinda TCK 188/3 kapsaminda uyusturucu veya uyarici madde ticareti yapma veya saglama sucu nedeniyle kamu davasi acilmasi talep edilmektedir.
Dosyada paketleme materyali, telefon inceleme tutanagi, parmak izi ekspertiz raporu, tanik beyanlari ve kriminal rapor bulunmaktadir.
Sanik ise ele gecen maddenin kisisel kullanim amacli oldugunu ve ticaret kastinin bulunmadigini savunmaktadir.
        `.repeat(8);

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.active).toBe(true);
        expect(skillPackage?.primaryDomain).toBe('ceza');
        expect(skillPackage?.queryMode).toBe('case_file');
        expect(skillPackage?.strategies).toHaveLength(3);

        const strategyA = skillPackage?.strategies?.[0]?.plan;
        expect(strategyA?.retrievalConcepts?.length).toBeLessThanOrEqual(3);
        expect(strategyA?.retrievalConcepts).toEqual(expect.arrayContaining([
            'uyusturucu madde ticareti',
        ]));
        expect(strategyA?.retrievalConcepts).not.toEqual(expect.arrayContaining([
            'paketleme',
            'tanik',
        ]));
        expect(strategyA?.evidenceConcepts).toEqual(expect.arrayContaining([
            'paketleme',
            'telefon incelemesi',
            'parmak izi',
            'tanik',
        ]));
        expectSemanticOnlyPlan(strategyA);
    });

    it('keeps C10 as non-binding metadata for TCK 188 package and seized-amount searches', () => {
        const rawText = 'TCK 188 kapsaminda uyusturucu satisi, paketleme, ele gecirilen madde miktari';

        const contract = resolveLegalSearchContract({
            rawText,
            preferredSource: 'all',
        });

        expect(contract.legalSearchPacket?.caseType).toBe('ceza_uyusturucu_paketleme');
        expect(contract.legalSearchPacket?.preferredBirimCodes).toEqual(expect.arrayContaining(['C10', 'C8', 'C20']));
        expect(contract.routingProfile?.primaryBirimCodes).toEqual(expect.arrayContaining(['C10']));
        expect(contract.routingProfile?.routingMode).toBe('semantic_content');
    });

    it('builds a 6284 protection plan around the law and remedy, not generic protective-tedbir text', () => {
        const contract = resolveLegalSearchContract({
            rawText: '6284 uyarinca uzaklastirma, ortak konuttan uzaklastirma ve tedbir ihlali halinde zorlama hapsi talep ediliyor.',
            preferredSource: 'all',
        });

        expect(contract.legalSearchPacket?.caseType).toBe('aile_6284');
        expect(contract.routingProfile?.primaryBirimCodes).toEqual(expect.arrayContaining(['H2']));
        expect(contract.routingProfile?.mustConcepts).toEqual(expect.arrayContaining(['6284', 'uzaklastirma']));
        expect(contract.routingProfile?.supportConcepts).toEqual(expect.arrayContaining(['zorlama hapsi', 'ortak konut']));
        expect(contract.aiSearchPlan?.candidateQueries?.join(' ')).toContain('zorlama hapsi');
    });

    it('routes muris muvazaasi with tapu iptali and tescil to property unless inheritance remedies dominate', () => {
        const propertyContract = resolveLegalSearchContract({
            rawText: 'Muris muvazaasi nedeniyle tapu iptali ve tescil davasinda tasinmaz devrinin muvazaali oldugu ileri surulmektedir.',
            preferredSource: 'all',
        });
        const inheritanceContract = resolveLegalSearchContract({
            rawText: 'Muris muvazaasi, tenkis, sakli pay ve miras payinin korunmasi birlikte tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(propertyContract.legalSearchPacket?.primaryDomain).toBe('gayrimenkul');
        expect(propertyContract.legalSearchPacket?.caseType).toBe('gayrimenkul_tapu');
        expect(propertyContract.routingProfile?.primaryBirimCodes).toEqual(expect.arrayContaining(['H1']));
        expect(propertyContract.routingProfile?.supportConcepts || []).not.toContain('sakli pay');
        expect(inheritanceContract.legalSearchPacket?.primaryDomain).toBe('miras');
    });

    it('keeps 270-hour overtime and construction-contract metadata general rather than legacy-only', () => {
        const overtimeContract = resolveLegalSearchContract({
            rawText: 'Yillik 270 saat uzeri fazla calisma icin iscinin yazili onayi, bordro ve puantaj kayitlari tartisiliyor.',
            preferredSource: 'all',
        });
        const constructionContract = resolveLegalSearchContract({
            rawText: 'Arsa payi karsiligi insaat sozlesmesinde yuklenici temerrudu, eksik imalat ve gecikme tazminati isteniyor.',
            preferredSource: 'all',
        });

        expect(overtimeContract.legalSearchPacket?.caseType).toBe('is_hukuku_fazla_calisma_270_saat');
        expect(overtimeContract.routingProfile?.primaryBirimCodes).toEqual(expect.arrayContaining(['H9']));
        expect(overtimeContract.routingProfile?.supportConcepts).toEqual(expect.arrayContaining(['iscinin onayi']));

        expect(constructionContract.legalSearchPacket?.caseType).toBe('borclar_arsa_payi_karsiligi_insaat');
        expect(constructionContract.routingProfile?.primaryBirimCodes).toEqual(expect.arrayContaining(['H6']));
        expect(constructionContract.routingProfile?.secondaryBirimCodes).toEqual(expect.arrayContaining(['H15', 'H23']));
    });

    it('routes hakaret dosyalarini 4. ceza dairesi odakli skill ile kurar', () => {
        const rawText = `
Sanik hakkinda kamu gorevlisine hakaret, cumhurbaskanina hakaret ve gorevi yaptirmamak icin direnme
suclarindan ceza davasi acilmistir. Sosyal medya paylasimlari, tanik anlatimlari ve mesaj icerikleri tartisilmaktadir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('ceza');
        expect(skillPackage?.context?.subdomain).toBe('ceza_hakaret_kamu_duzeni');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes cinsel istismar dosyalarini 9. ceza dairesi odakli skill ile kurar', () => {
        const rawText = `
Sanik hakkinda TCK 103 kapsaminda cocuklarin cinsel istismari sucu nedeniyle kamu davasi acilmistir.
Magdur beyani, adli tip raporu ve psikolog gorusu dosyada degerlendirilmektedir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('ceza');
        expect(skillPackage?.context?.subdomain).toBe('ceza_cinsel');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes kacakcilik dosyalarini 7. ceza dairesi odakli skill ile kurar', () => {
        const rawText = `
Sanik hakkinda akaryakit kacakciligi ve gumruk kacakciligi suclariyla ilgili ceza davasinda
arama tutanaklari, irsaliyeler ve faturalar tartisilmaktadir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('ceza');
        expect(skillPackage?.context?.subdomain).toBe('ceza_kacakcilik_bankacilik');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes trafik taksir dosyalarini 12. ceza dairesi odakli skill ile kurar', () => {
        const rawText = `
Sanik hakkinda taksirle oldurme ve trafik guvenligini tehlikeye sokma suclari nedeniyle acilan ceza davasinda
bilirkişi raporu, trafik tutanagi ve kusur dagilimi tartisilmaktadir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('ceza');
        expect(skillPackage?.context?.subdomain).toBe('ceza_taksir_ozel_hayat_trafik');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes aile metinlerini aile skilline yonlendirir', () => {
        const rawText = `
Davaci, TMK 166 kapsaminda bosanma, nafaka ve velayet talebinde bulunmaktadir.
Cocugun ustun yarari, kisisel iliski duzeni ve sosyal inceleme raporu dosyada tartisilmaktadir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.active).toBe(true);
        expect(skillPackage?.primaryDomain).toBe('aile');
        expect(skillPackage?.context?.domainLabel).toBe('Aile hukuku');
        expect(skillPackage?.context?.strictResultMode).toBe(true);
        expect(skillPackage?.context?.subdomain).toBe('aile_bosanma');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
        expect(skillPackage?.strategies?.map((item) => item.plan.strategyCode)).toEqual(['A', 'B', 'C']);
        expect(skillPackage?.strategies?.[0]?.plan?.retrievalConcepts).toEqual(expect.arrayContaining([
            'bosanma',
            'tmk 166',
        ]));
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('+"bosanma"');
    });

    it('routes ticari icra itirazin iptali metinlerini 11. hukuk odakli alt skill ile kurar', () => {
        const rawText = `
Davaci, cari hesap alacagindan kaynaklanan itirazin iptali davasinda alacagin ispatini, icra inkar tazminatini,
IIK 67 kapsamindaki kosullari, ticari defterleri, faturalar ile mutabakat kayitlarini tartismaktadir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.active).toBe(true);
        expect(skillPackage?.primaryDomain).toBe('icra');
        expect(skillPackage?.context?.strictResultMode).toBe(true);
        expect(skillPackage?.context?.subdomain).toBe('icra_ticari_itirazin_iptali');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses).toEqual(expect.arrayContaining([
            'itirazin iptali cari hesap alacagi icra inkar tazminati',
            'menfi tespit istirdat icra takibi',
            'IIK 67 itirazin iptali',
        ]));
        expect(skillPackage?.strategies?.[0]?.plan?.negativeConcepts).toEqual(expect.arrayContaining([
            'nafaka',
            'velayet',
            'bosanma',
        ]));
    });

    it('keeps icra mahkemesi ve haciz odakli metinleri 12. hukuk odakli skillde tutar', () => {
        const rawText = `
Davaci, icra mahkemesinde haczedilemezlik sikayeti, maas haczi, odeme emrine itiraz ve itirazin kaldirilmasi
sebepleriyle takip hukukuna iliskin sikayetlerini ileri surmustur.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.active).toBe(true);
        expect(skillPackage?.primaryDomain).toBe('icra');
        expect(skillPackage?.context?.subdomain).toBe('icra_itirazin_kaldirilmasi_sikayet');
        expectSemanticOnlyContext(skillPackage?.context);
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes idare metinlerini idare skilline yonlendirir', () => {
        const rawText = `
Davaci, imar para cezasi, yikim karari ve ruhsat iptali nedeniyle tam yargi davasinda
orantililik ilkesinin, kazanilmis hak iddiasinin ve belediye islemlerinin sonuclarini tartismaktadir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.active).toBe(true);
        expect(skillPackage?.primaryDomain).toBe('idare');
        expect(skillPackage?.context?.domainLabel).toBe('Idare hukuku');
        expect(skillPackage?.context?.subdomain).toBe('idare_imar');
        expect(skillPackage?.sourceTargets).toEqual(expect.arrayContaining(['danistay']));
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
        expect(skillPackage?.strategies?.[0]?.plan?.retrievalConcepts).toEqual(expect.arrayContaining([
            'imar para cezasi',
        ]));
        expect(skillPackage?.strategies?.[0]?.plan?.negativeConcepts).toEqual(expect.arrayContaining([
            'ceza dairesi',
            'hukuk dairesi',
        ]));
    });

    it('routes marka iltibas metinlerini ticaret skilline yonlendirir', () => {
        const rawText = `
Davaci, tescilli markasina iltibas olusturan kullanim nedeniyle marka hakkina tecavuzun tespiti,
haksiz rekabetin durdurulmasi ve markanin hukumsuzlugu taleplerini ileri surmektedir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.active).toBe(true);
        expect(skillPackage?.primaryDomain).toBe('ticaret');
        expect(skillPackage?.context?.subdomain).toBe('ticaret_marka_iltibas');
        expectSemanticOnlyContext(skillPackage?.context);
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses).toEqual(expect.arrayContaining([
            '+\"marka\" +\"karistirilma ihtimali\" +\"haksiz rekabet\"',
        ]));
    });

    it('does not let mismatched ai plan overwrite an explicit ticaret packet', () => {
        const { legalSearchPacket } = resolveLegalSearchContract({
            rawText: '',
            preferredSource: 'all',
            explicitPacket: {
                primaryDomain: 'ticaret',
                preferredSource: 'yargitay',
                searchSeedText: 'marka tescil iltibas hukumsuzluk haksiz rekabet',
                requiredConcepts: ['marka hakki', 'haksiz rekabet', 'iltibas'],
                supportConcepts: ['tescil', 'hukumsuzluk', 'tecavuz'],
            },
            aiSearchPlan: {
                primaryDomain: 'gayrimenkul',
                decisionType: 'gayrimenkul_tapu',
                retrievalConcepts: ['tapu iptali', 'tescil'],
                supportConcepts: ['muris muvazaasi'],
                searchClauses: ['+\"tapu iptali\" +\"tescil\" +\"muris muvazaasi\"'],
            },
        });

        expect(legalSearchPacket?.primaryDomain).toBe('ticaret');
        expect(legalSearchPacket?.caseType).not.toBe('gayrimenkul_tapu');
        expect((legalSearchPacket?.searchVariants || []).some((item) => item.query.includes('tapu iptali'))).toBe(false);
    });

    it('repairs mojibake text before planning', () => {
        const repaired = sanitizeLegalInput(`M${'\u00c3\u00bc'}vekkil hatal${'\u00c4\u00b1'} EFT nedeniyle parayi geri alamadi.`);
        expect(repaired.encodingRepaired).toBe(true);
        expect(repaired.text).toContain('Müvekkil');
        expect(repaired.text).toContain('hatalı EFT');
    });

    it('routes kamudaki mobbing ve tam yargi metinlerini idareye zorlar', () => {
        const rawText = `
Muvekkil bir devlet universitesinde kadrolu memurdur. Rektorluk degisimi sonrasinda gecici gorevlendirme ile farkli ilcelere surulmus,
Idare Mahkemesinde bu islemlerin iptali icin davalar acmis, hizmet kusuru ve tam yargi davasina konu olacak sistematik mobbing yasamistir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('idare');
        expect(skillPackage?.sourceTargets).toEqual(expect.arrayContaining(['danistay']));
    });

    it('routes kamu ihale yasaklama metinlerini anayasa yerine danistay idareye zorlar', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: [
                'Davaci sirket kamu ihalesinde sozlesmeye davet edilmis, gecici teminat ve 4734 kapsaminda ihaleden yasaklama islemi tesis edilmistir.',
                'Mucbir sebep, 4735 sayili Kanun, olcululuk, kusur ve yasaklama kararinin sebep unsuru tartisilmaktadir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('idare');
        expect(skillPackage?.context?.subdomain).toBe('idare_kamu_ihale_yasaklama');
        expect(skillPackage?.sourceTargets).toEqual(expect.arrayContaining(['danistay']));
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).not.toContain('anayasa');
    });

    it('routes bilisim dolandiricilik metinlerini uyusturucu sorgularina kaydirmaz', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: [
                'Sanik hakkinda TCK 158 kapsaminda bilisim sistemi kullanilarak nitelikli dolandiricilik iddiasi vardir.',
                'Internet bankaciligi, banka hesabi, para transferi, IP log ve dijital delil tartisilmaktadir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('ceza');
        expect(skillPackage?.context?.subdomain).toBe('ceza_bilisim_dolandiricilik');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).toContain('dolandiricilik');
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).not.toContain('uyusturucu');
    });

    it('routes sendikal fesih metinlerini ise iade icinde sendikal profile tasir', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: [
                'Davaci isci sendika uyeligi ve sendikal orgutlenme nedeniyle performans bahanesiyle isten cikarildigini ileri surmektedir.',
                'Sendikal fesih, ise iade, gecersiz fesih ve sendikal tazminat talepleri tartisilmaktadir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('is_hukuku');
        expect(skillPackage?.context?.subdomain).toBe('is_hukuku_sendikal_fesih');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).toContain('sendikal');
    });

    it('repairs generic hard-case diagnosis into the real legal institution', async () => {
        const rawText = `
Muvekkilim, mobil bankacilik uzerinden sirketinin tedarikcisine odeme yapacakken IBAN numarasinda yaptigi hata nedeniyle
450.000 TL parayi tanimadigi bir kisinin hesabina gondermistir. Karsi taraf parayi iade etmemektedir.
        `;

        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        const strategies = await buildSearchStrategies({
            rawText,
            preferredSource: 'all',
            skillPackage,
        });

        expect(strategies[0].legalDiagnosis).toContain('sebepsiz zenginlesme');
        expect(strategies[0].plan.initialKeyword).toContain('sebepsiz');
        expect(strategies[0].plan.requestedRelief).toBeTruthy();
        expect(strategies[0].plan.diagnosisConfidence).toBeGreaterThan(0.5);
    });

    it('keeps strategy order and ceza negatives when skill package is passed into strategy builder', async () => {
        const rawText = 'TCK 191 kapsaminda kullanmak icin uyusturucu madde bulundurma sucunda kisisel kullanim siniri ve kullanici tanik beyaninin delil degeri.';
        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });

        const strategies = await buildSearchStrategies({
            rawText,
            preferredSource: 'all',
            skillPackage,
        });

        expect(strategies.map((item) => item.plan.strategyCode)).toEqual(['A', 'B', 'C']);
        expect(strategies[0].plan.primaryDomain).toBe('ceza');
        expect(strategies[0].plan.initialKeyword).toContain('uyusturucu');
        expect(strategies[0].plan.negativeConcepts).toEqual(expect.arrayContaining([
            'hukuk dairesi',
            '4. hukuk dairesi',
            'danistay',
        ]));
        expect(strategies[0].plan.searchClauses).toEqual(expect.arrayContaining([
            '+\"kullanmak icin bulundurma\" +\"kisisel kullanim siniri\" +\"beraat\"',
        ]));
        expectSemanticOnlyPlan(strategies[0].plan);
    });

    it('splits anayasa bireysel basvuru ile norm denetimini ayri skill planlarina ayirir', () => {
        const bireyselText = `
Basvurucu, adil yargilanma hakkinin ve makul sure ilkesinin ihlal edildigini, ic hukuk yollarini tukettigini
ve bireysel basvuru kapsaminda yeniden yargilama ile manevi tazminat talep ettigini belirtmistir.
        `;
        const normText = `
Mahkeme, kanun hukmunun Anayasa'ya aykiriligi itirazini ciddi bulmus; esitlik ilkesi, belirlilik ilkesi
ve olcululuk yonunden norm denetimi yoluna gidilmesini tartismistir.
        `;

        const bireyselPackage = buildSkillBackedSearchPackage({
            rawText: bireyselText,
            preferredSource: 'all',
        });
        const normPackage = buildSkillBackedSearchPackage({
            rawText: normText,
            preferredSource: 'all',
        });

        expect(bireyselPackage?.primaryDomain).toBe('anayasa');
        expect(bireyselPackage?.context?.subdomain).toBe('anayasa_bireysel_basvuru_makul_sure');
        expect(bireyselPackage?.context?.decisionType).toBe('bireysel_basvuru');
        expect(bireyselPackage?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('+"bireysel basvuru"');

        expect(normPackage?.primaryDomain).toBe('anayasa');
        expect(normPackage?.context?.subdomain).toBe('anayasa_norm_denetimi');
        expect(normPackage?.context?.decisionType).toBe('norm_denetimi');
        expect(normPackage?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('+"anayasaya aykirilik"');
    });

    it('prefers H11 only for ticaret genel kurul and keeps marka routing separate', () => {
        const genelKurulPackage = buildSkillBackedSearchPackage({
            rawText: 'Anonim sirket genel kurul kararinin iptali, TTK 445 ve TTK 446 kapsaminda pay sahipligi ve cagri usulsuzlugu tartisilmaktadir.',
            preferredSource: 'all',
        });
        const markaPackage = buildSkillBackedSearchPackage({
            rawText: 'Tescilli markaya iltibas olusturan kullanim nedeniyle marka tecavuzu, hukumsuzluk ve haksiz rekabet iddialari tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(genelKurulPackage?.context?.subdomain).toBe('ticaret_genel_kurul');
        expectSemanticOnlyPlan(genelKurulPackage?.strategies?.[0]?.plan);
        expect(genelKurulPackage?.strategies?.[0]?.plan?.denyConcepts).toEqual(expect.arrayContaining(['icra', 'kambiyo']));

        expect(markaPackage?.context?.subdomain).toBe('ticaret_marka_iltibas');
        expectSemanticOnlyPlan(markaPackage?.strategies?.[0]?.plan);
        expect(markaPackage?.strategies?.[0]?.plan?.denyConcepts).toEqual(expect.arrayContaining(['tapu', 'cari hesap']));
    });

    it('uses contrast wording to avoid routing excluded topics as the main issue', () => {
        const genelKurulPackage = buildSkillBackedSearchPackage({
            rawText: [
                'Anonim sirket genel kurul kararlarinin iptali, TTK 445, TTK 446, pay sahipligi ve cagri usulsuzlugu konulu emsal araniyor.',
                'Arama marka kararlarini degil, anonim sirket genel kurul iptali kararlarini bulmalidir.',
                'Yonetim kurulu karari iptali veya marka iltibas sonucu degil, pay sahibinin dava hakki tartisilmaktadir.',
            ].join(' '),
            preferredSource: 'all',
        });
        const ailePackage = buildSkillBackedSearchPackage({
            rawText: [
                '6284 sayili Kanun kapsaminda musterek konuttan uzaklastirma, ortak konutun korunan kisiye tahsisi ve zorlama hapsi emsali araniyor.',
                'Arama bosanma nafaka velayet kararlarini degil, 6284 kapsaminda koruyucu tedbir kararlarini oncelemelidir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(genelKurulPackage?.context?.subdomain).toBe('ticaret_genel_kurul');
        expect(genelKurulPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).toContain('genel kurul');
        expect(genelKurulPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).not.toContain('marka');

        expect(ailePackage?.context?.subdomain).toBe('aile_6284');
        expect(ailePackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).toContain('6284');
        expect(ailePackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).not.toContain('bosanma');
    });

    it('does not let generic fair-trial boilerplate override imar routing', async () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: [
                'Davaci sirket belediyeden aldigi yapi ruhsati ile insaata baslamis, sonradan imar plani degismis ve yikim karari verilmistir.',
                'Uyusmazlik imar plani, yapi ruhsati, kazanilmis hak, encumen karari ve yikim isleminin hukuka uygunluguna iliskindir.',
                'Dosyada usul ekonomisi ile adil yargilanma dengesinin nasil kurulacagi da tartisilacaktir.',
            ].join(' '),
            preferredSource: 'all',
        });
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        expect(skillPackage?.primaryDomain).toBe('idare');
        expect(skillPackage?.context?.subdomain).toBe('idare_imar');
        expect(__testables.inferPrimaryDomain({
            effectiveText: [
                'imar plani yapi ruhsati yikim karari kazanilmis hak belediye',
                'adil yargilanma gerekceli karar',
            ].join(' '),
            source: 'all',
            filters: {},
        })).toBe('idare');
    }, 15000);

    it('keeps construction contract disputes in borclar even when permit background exists', async () => {
        const rawText = [
            'Arsa payi karsiligi insaat sozlesmesinde yuklenici eksik imalat, ayipli is ve gecikme tazminati nedeniyle sorumludur.',
            'Dosyada yapi ruhsati ve belediye yazismalari arka plan olarak gecmektedir.',
        ].join(' ');
        const skillPackage = buildSkillBackedSearchPackage({
            rawText,
            preferredSource: 'all',
        });
        const { __testables } = await import('../lib/legal/simpleBedestenService.js');

        expect(skillPackage?.primaryDomain).toBe('borclar');
        expect(skillPackage?.context?.subdomain).toBe('borclar_arsa_payi_karsiligi_insaat');
        expect(__testables.inferPrimaryDomain({
            effectiveText: rawText,
            source: 'all',
            filters: {},
        })).toBe('borclar');
    }, 15000);

    it('builds routing profile with anayasa source-first policy and D3 tax chamber group', () => {
        const anayasaContract = resolveLegalSearchContract({
            rawText: 'Anayasa Mahkemesi bireysel basvurusunda makul surede yargilanma hakkinin ihlali nedeniyle manevi tazminat talep edilmektedir.',
            preferredSource: 'all',
            explicitPacket: {
                primaryDomain: 'anayasa',
                preferredSource: 'anayasa',
            },
        });
        const vergiContract = resolveLegalSearchContract({
            rawText: 'Sahte fatura nedeniyle KDV indirimi reddi, vergi ziya cezasi ve resen tarhiyat islemine karsi acilan vergi davasi.',
            preferredSource: 'all',
            explicitPacket: {
                primaryDomain: 'vergi',
                preferredSource: 'danistay',
            },
        });

        expect(anayasaContract.legalSearchPacket?.caseType).toBe('anayasa_bireysel_basvuru_makul_sure');
        expect(anayasaContract.routingProfile?.sourcePolicy).toBe('anayasa');
        expect(anayasaContract.routingProfile?.routingMode).toBe('semantic_content');
        expect(anayasaContract.routingProfile?.primaryBirimCodes).toEqual([]);
        expect(anayasaContract.routingProfile?.secondaryBirimCodes).toEqual([]);
        expect(anayasaContract.routingProfile?.strictMatchMode).toBe('must_support');
        expect(anayasaContract.routingProfile?.mustConcepts).toEqual(expect.arrayContaining(['bireysel basvuru', 'makul sure']));

        expect(vergiContract.legalSearchPacket?.caseType).toBe('vergi_kdv_sahte_fatura');
        expect(vergiContract.routingProfile?.primaryBirimCodes).toEqual(expect.arrayContaining(['D3']));
        expect(Array.isArray(vergiContract.routingProfile?.secondaryBirimCodes)).toBe(true);
        expect(vergiContract.routingProfile?.routingMode).toBe('semantic_content');
    });

    it('routes borclar kira metinlerini H3 primary with H12 and H11 secondary support', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Kira sozlesmesinden dogan tahliye, kira artisi, tahliye taahhudu ve finansal kiralama savunmalari birlikte tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('borclar');
        expect(skillPackage?.context?.subdomain).toBe('borclar_kira');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes gayrimenkul tapu ve muris muvazaasi metinlerini H1 hard primary ile kurar', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Yolsuz tescil nedeniyle tapu iptali ve tescil istemiyle tapu kaydi, tasinmaz devri ve mulkiyet iliskisi tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('gayrimenkul');
        expect(skillPackage?.context?.subdomain).toBe('gayrimenkul_tapu');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes konkordato ve iflas metinlerini H6 primary with H23 legacy secondary support', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Konkordato tasdiki, iflas, sira cetveli ve kayit kabul-terkin istemleri ayni ticari uyusmazlikta tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('ticaret');
        expect(skillPackage?.context?.subdomain).toBe('ticaret_konkordato_iflas');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes tuketici ayipli mal metinlerini H3 hard primary ile kurar', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Ayipli mal nedeniyle bedel iadesi, degisim, garanti ve tuketici hakem heyeti karari tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('tuketici');
        expect(skillPackage?.context?.subdomain).toBe('tuketici_ayipli_mal');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes sigorta trafik uyusmazliklarini H4 primary with H11 secondary support', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Trafik kazasi nedeniyle deger kaybi, destekten yoksun kalma ve sigorta sirketinin tazminat sorumlulugu tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('sigorta');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes miras muris muvazaasi metinlerini H1 primary with H7 secondary support', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Muris muvazaasi nedeniyle tapu iptali ve tescil istemiyle sakli pay, mirascilik ve tenkis sorunlari birlikte ileri surulmektedir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('miras');
        expect(skillPackage?.context?.subdomain).toBe('miras_muris_muvazaasi');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes idare disiplin metinlerini D12 primary with D2 and D5 secondary support', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: '657 sayili Kanun kapsaminda memura verilen kademe ilerlemesinin durdurulmasi cezasi, disiplin kurulu karari ve memurluk statusu idari yargida tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('idare');
        expect(skillPackage?.context?.subdomain).toBe('idare_disiplin');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('routes vergi gumruk otv metinlerini D7 primary with VDDK secondary support', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: 'Ithalatta alinan OTV ve gumruk vergilerine iliskin tarhiyat, gumruk idaresi islemleri ve ithalat rejimi ihtilaflari tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('vergi');
        expect(skillPackage?.context?.subdomain).toBe('vergi_gumruk_otv');
        expectSemanticOnlyPlan(skillPackage?.strategies?.[0]?.plan);
    });

    it('surfaces skill diagnostics and zero-result messaging to the frontend helper', () => {
        const diagnostics = extractLegalSearchDiagnostics({
            results: [],
            skillDiagnostics: {
                active: true,
                skillId: 'turk-hukuku-karar-arama',
                primaryDomain: 'ceza',
                domainLabel: 'Ceza',
                attemptedStrategies: ['A', 'B', 'C'],
                fallbackAttempted: true,
                zeroResultReason: 'skill_no_match',
                zeroResultMessage: 'Ceza skill dogru alani aradi ama uygun karar bulamadi.',
            },
        }, []);

        expect(diagnostics.skillDiagnostics?.active).toBe(true);
        expect(diagnostics.zeroResultReason).toBe('skill_no_match');
        expect(diagnostics.zeroResultMessage).toBe('Ceza skill dogru alani aradi ama uygun karar bulamadi.');
    });

    it('splits icra wave-1 intents into menfi tespit, meskeniyet, and ihalenin feshi variants', () => {
        const menfiTespit = buildSkillBackedSearchPackage({
            rawText: 'Davali, IIK 72 kapsaminda menfi tespit ve icra inkar tazminati savunmasi ileri surmektedir.',
            preferredSource: 'all',
        });
        const meskeniyet = buildSkillBackedSearchPackage({
            rawText: 'Haczedilemezlik ve meskeniyet sikayeti ile haline munasip ev oldugu ileri surulmektedir.',
            preferredSource: 'all',
        });
        const ihaleFeshi = buildSkillBackedSearchPackage({
            rawText: 'Ihalenin feshi isteminde kiymet takdiri, satis ilani ve usulsuzluk iddialari tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(menfiTespit?.primaryDomain).toBe('icra');
        expect(menfiTespit?.context?.subdomain).toBe('icra_menfi_tespit');
        expect(menfiTespit?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('IIK 72');

        expect(meskeniyet?.primaryDomain).toBe('icra');
        expect(meskeniyet?.context?.subdomain).toBe('icra_meskeniyet');
        expectSemanticOnlyPlan(meskeniyet?.strategies?.[0]?.plan);

        expect(ihaleFeshi?.primaryDomain).toBe('icra');
        expect(ihaleFeshi?.context?.subdomain).toBe('icra_ihalenin_feshi');
        expect(ihaleFeshi?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('kiymet takdiri');
    });

    it('splits is hukuku wave-1 intents into fazla mesai, 270 saat, hizmet tespiti, and is kazasi rucu variants', () => {
        const fazlaMesai = buildSkillBackedSearchPackage({
            rawText: 'Fazla mesai alacagi icin puantaj, bordro ve ucret hesap pusulasi birlikte tartisilmaktadir.',
            preferredSource: 'all',
        });
        const ikiYuzYetmisSaat = buildSkillBackedSearchPackage({
            rawText: 'Yillik 270 saat uzeri fazla calisma yapildigi, bordro ve devam cizelgeleri ile ileri surulmektedir.',
            preferredSource: 'all',
        });
        const hizmetTespiti = buildSkillBackedSearchPackage({
            rawText: 'Hizmet tespiti davasinda SGK kayitlari, 5510 sayili Kanun ve prim bildirimi tartisilmaktadir.',
            preferredSource: 'all',
        });
        const isKazasiRucu = buildSkillBackedSearchPackage({
            rawText: 'Is kazasi nedeniyle SGK rucu ve kusur payi ile meslek hastaligi tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(fazlaMesai?.context?.subdomain).toBe('is_hukuku_fazla_mesai_puantaj');
        expect(fazlaMesai?.strategies?.[0]?.plan?.retrievalConcepts).toEqual(expect.arrayContaining([
            'fazla mesai',
            'fazla calisma',
        ]));

        expect(ikiYuzYetmisSaat?.context?.subdomain).toBe('is_hukuku_fazla_calisma_270_saat');
        expect(ikiYuzYetmisSaat?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('270 saat');

        expect(hizmetTespiti?.context?.subdomain).toBe('is_hukuku_hizmet_tespiti_sgk');
        expect(hizmetTespiti?.strategies?.[0]?.plan?.retrievalConcepts).toEqual(expect.arrayContaining([
            'hizmet tespiti',
            'sigortalilik tespiti',
        ]));

        expect(isKazasiRucu?.context?.subdomain).toBe('is_hukuku_is_kazasi_rucu');
        expect(isKazasiRucu?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('is kazasi');
    });

    it('splits ceza uyuşturucu wave-1 intents into usage-defense and packaging variants', () => {
        const kullanmaSavunmasi = buildSkillBackedSearchPackage({
            rawText: 'Sanik, kullanmak icin bulundurma ve kisisel kullanim siniri savunmasi ile TCK 191 uygulanmasini istemektedir.',
            preferredSource: 'all',
        });
        const paketleme = buildSkillBackedSearchPackage({
            rawText: 'Dosyada paketleme, hassas terazi ve ele gecirilen miktar TCK 188 kastini tartismaktadir.',
            preferredSource: 'all',
        });

        expect(kullanmaSavunmasi?.primaryDomain).toBe('ceza');
        expect(kullanmaSavunmasi?.context?.subdomain).toBe('ceza_uyusturucu_kullanma_savunmasi');
        expect(kullanmaSavunmasi?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('TCK 191');

        expect(paketleme?.primaryDomain).toBe('ceza');
        expect(paketleme?.context?.subdomain).toBe('ceza_uyusturucu_paketleme');
        expect(paketleme?.strategies?.[0]?.plan?.evidenceConcepts).toEqual(expect.arrayContaining([
            'paketleme',
            'hassas terazi',
        ]));
    });

    it('keeps ise iade and performans feshi as the primary issue when alacak signals are secondary', () => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: [
                'Isci, performans dusuklugu gerekcesiyle savunma alinmadan feshedilen is sozlesmesi icin ise iade istemektedir.',
                'Feshin objektif kriterlere dayanmadigi, is guvencesi ve gecersiz fesih kosullarinin tartisilmasi gerektigi belirtilmistir.',
                'Dosyada fazla mesai, bordro ve puantaj kayitlari yalnizca yan alacak olarak gecmektedir.',
            ].join(' '),
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe('is_hukuku');
        expect(skillPackage?.context?.subdomain).toBe('is_hukuku_ise_iade');
        expect(skillPackage?.strategies?.[0]?.plan?.retrievalConcepts).toEqual(expect.arrayContaining([
            'ise iade',
            'gecersiz fesih',
        ]));
        expect(skillPackage?.strategies?.[0]?.plan?.searchClauses?.join(' ')).not.toContain('fazla mesai puantaj');
    });

    it('splits borclar wave-1 intents into kira ihtiyaci and arsa payi karsiligi insaat variants', () => {
        const kiraIhtiyac = buildSkillBackedSearchPackage({
            rawText: 'TBK 350 kapsamında ihtiyac nedeniyle tahliye, konut ihtiyaci ve samimi gereksinim tartisilmaktadir.',
            preferredSource: 'all',
        });
        const arsaPayi = buildSkillBackedSearchPackage({
            rawText: 'Arsa payi karsiligi insaat sozlesmesinde yuklenici, bagimsiz bolum ve eksik imalat ile gecikme tazminati tartisilmaktadir.',
            preferredSource: 'all',
        });

        expect(kiraIhtiyac?.primaryDomain).toBe('borclar');
        expect(kiraIhtiyac?.context?.subdomain).toBe('borclar_kira_ihtiyac');
        expect(kiraIhtiyac?.strategies?.[0]?.plan?.searchClauses?.[0]).toContain('TBK 350');

        expect(arsaPayi?.primaryDomain).toBe('borclar');
        expect(arsaPayi?.context?.subdomain).toBe('borclar_arsa_payi_karsiligi_insaat');
        expect(arsaPayi?.strategies?.[0]?.plan?.retrievalConcepts).toEqual(expect.arrayContaining([
            'arsa payi karsiligi insaat',
            'yuklenici',
        ]));
    });
});
