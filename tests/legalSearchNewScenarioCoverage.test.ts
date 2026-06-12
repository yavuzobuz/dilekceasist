// @ts-nocheck
import { describe, expect, it } from 'vitest';
import { buildSkillBackedSearchPackage } from '../lib/legal/legal-search-skill.js';
import { applyPrecedentApplicabilityScoring } from '../lib/legal/legal-precedent-scoring.js';

const scenarioCases = [
    {
        name: 'tuketici davali satici ayipli arac savunmasi',
        rawText: [
            'Davalı satıcı, tüketicinin ayıplı araç iddiasına karşı araçtaki arızanın kullanıcı hatasından kaynaklandığını savunmaktadır.',
            'Dosyada servis kayıtları, garanti belgesi, ekspertiz raporu, ücretsiz onarım ve bedel iadesi talepleri tartışılmaktadır.',
        ].join(' '),
        expectedDomain: 'tuketici',
        expectedSubdomain: 'tuketici_ayipli_mal',
        expectedPrimaryCodes: ['H3'],
        userRole: 'Davalı',
        resultText: 'Ayıbın üretim kaynaklı olduğunun ispatlanamadığı ve tüketicinin bedel iadesi talebinin reddine karar verilmesi gerektiği belirtilmiştir.',
        expectedTarget: 'respondent',
        expectedDirection: 'lehe',
    },
    {
        name: 'eser sozlesmesi davaci is sahibi ayipli ifa',
        rawText: [
            'Davacı iş sahibi, eser sözleşmesi kapsamında yüklenicinin ayıplı ve eksik iş yaptığını ileri sürmektedir.',
            'TBK 470 ve TBK 474 çerçevesinde bedel indirimi, onarım gideri ve zarar tazmini talep edilmektedir.',
        ].join(' '),
        expectedDomain: 'borclar',
        expectedSubdomain: 'borclar_vekalet_eser',
        expectedPrimaryCodes: ['H6'],
        userRole: 'Davacı',
        resultText: 'Eksik ve ayıplı ifa nedeniyle davanın kabulüne, onarım bedeli ile zararın davalıdan tahsiline karar verilmesi gerekir.',
        expectedTarget: 'claimant',
        expectedDirection: 'lehe',
    },
    {
        name: 'kat karsiligi insaat davaci arsa sahibi gec teslim',
        rawText: [
            'Davacı arsa sahibi, kat karşılığı inşaat sözleşmesinde yüklenicinin bağımsız bölümleri geç teslim ettiğini ileri sürmektedir.',
            'Gecikme tazminatı, eksik imalat, ayıplı iş, iskan ruhsatı ve kira kaybı talepleri birlikte değerlendirilmektedir.',
        ].join(' '),
        expectedDomain: 'borclar',
        expectedSubdomain: 'borclar_arsa_payi_karsiligi_insaat',
        expectedPrimaryCodes: ['H6'],
        userRole: 'Davacı arsa sahibi',
        resultText: 'Yüklenicinin temerrüdü ve eksik imalat nedeniyle davanın kabulüne, gecikme tazminatının tahsiline karar verilmesi isabetlidir.',
        expectedTarget: 'claimant',
        expectedDirection: 'lehe',
    },
    {
        name: 'cinsel taciz sanik savunmasi delil yetersizligi',
        rawText: [
            'Sanık hakkında TCK 105 kapsamında cinsel taciz suçundan kamu davası açılmıştır.',
            'Savunma, mağdur beyanının çelişkili olduğunu, mesaj kayıtlarının taciz kastını göstermediğini ve beraat gerektiğini ileri sürmektedir.',
        ].join(' '),
        expectedDomain: 'ceza',
        expectedSubdomain: 'ceza_cinsel',
        expectedPrimaryCodes: ['C9'],
        userRole: 'Sanık',
        resultText: 'Cinsel taciz suçunda mahkumiyete yeterli kesin ve somut delil bulunmadığından şüpheden sanık yararlanır ilkesi gereği beraat kararı verilmesi gerekir.',
        expectedTarget: 'defense',
        expectedDirection: 'lehe',
    },
    {
        name: 'ise iade davaci isci gecersiz fesih',
        rawText: [
            'Davacı işçi, performans düşüklüğü gerekçesiyle yapılan feshin geçersiz olduğunu ileri sürmektedir.',
            'Savunma alınmadan fesih, işe iade, boşta geçen süre ücreti ve işe başlatmama tazminatı talep edilmektedir.',
        ].join(' '),
        expectedDomain: 'is_hukuku',
        expectedSubdomain: 'is_hukuku_ise_iade',
        expectedPrimaryCodes: ['H9'],
        userRole: 'Davacı işçi',
        resultText: 'Feshin geçersizliği nedeniyle işe iade talebinin kabulüne ve işe başlatmama tazminatına hükmedilmesi gerekir.',
        expectedTarget: 'claimant',
        expectedDirection: 'lehe',
    },
    {
        name: 'icra meskeniyet davali borclu haczedilemezlik',
        rawText: [
            'Davalı borçlu, aile konutu niteliğindeki taşınmaz hakkında meskeniyet ve haczedilemezlik şikayeti ileri sürmektedir.',
            'Haline münasip ev, kıymet takdiri ve icra mahkemesinde haczin kaldırılması talebi tartışılmaktadır.',
        ].join(' '),
        expectedDomain: 'icra',
        expectedSubdomain: 'icra_meskeniyet',
        expectedPrimaryCodes: ['H12'],
        userRole: 'Davalı borçlu',
        resultText: 'Borçlunun haline münasip ev iddiası kanıtlandığından haczedilemezlik şikayetinin kabulüne ve haczin kaldırılmasına karar verilmelidir.',
        expectedTarget: 'respondent',
        expectedDirection: 'lehe',
    },
    {
        name: 'miras davaci mirasci muris muvazaasi',
        rawText: [
            'Davacı mirasçı, muris muvazaası nedeniyle tapu iptali ve tescil istemektedir.',
            'Saklı pay, miras bırakanın gerçek iradesi, tenkis ve taşınmaz devri delilleri dosyada tartışılmaktadır.',
        ].join(' '),
        expectedDomain: 'miras',
        expectedSubdomain: 'miras_muris_muvazaasi',
        expectedPrimaryCodes: ['H1'],
        userRole: 'Davacı mirasçı',
        resultText: 'Muris muvazaası olgusu kanıtlandığından tapu iptali ve tescil talebinin kabulüne karar verilmesi gerekir.',
        expectedTarget: 'claimant',
        expectedDirection: 'lehe',
    },
    {
        name: 'ticaret davaci marka iltibas haksiz rekabet',
        rawText: [
            'Davacı şirket, tescilli markasına benzer ibarenin e-ticaret satışlarında kullanıldığını ileri sürmektedir.',
            'Marka hakkına tecavüz, iltibas, karıştırılma ihtimali ve haksız rekabetin durdurulması talep edilmektedir.',
        ].join(' '),
        expectedDomain: 'ticaret',
        expectedSubdomain: 'ticaret_marka_iltibas',
        expectedPrimaryCodes: ['H11'],
        userRole: 'Davacı şirket',
        resultText: 'İltibas ve haksız rekabet koşulları oluştuğundan davanın kabulüne ve marka hakkına tecavüzün durdurulmasına karar verilmelidir.',
        expectedTarget: 'claimant',
        expectedDirection: 'lehe',
    },
    {
        name: 'idare davaci memur disiplin cezasi iptali',
        rawText: [
            'Davacı memur, 657 sayılı Kanun kapsamında verilen kademe ilerlemesinin durdurulması cezasının iptalini istemektedir.',
            'Disiplin kurulu kararı, savunma hakkı, ölçülülük ilkesi ve memurluk statüsü idari yargıda tartışılmaktadır.',
        ].join(' '),
        expectedDomain: 'idare',
        expectedSubdomain: 'idare_disiplin',
        expectedPrimaryCodes: ['D12'],
        userRole: 'Davacı memur',
        resultText: 'Savunma hakkı kısıtlanarak verilen disiplin cezasında hukuka uyarlık bulunmadığından işlemin iptaline karar verilmesi gerekir.',
        expectedTarget: 'claimant',
        expectedDirection: 'lehe',
    },
];

describe('legal search new scenario coverage', () => {
    it.each(scenarioCases)('routes and scores $name', (item) => {
        const skillPackage = buildSkillBackedSearchPackage({
            rawText: item.rawText,
            preferredSource: 'all',
        });

        expect(skillPackage?.primaryDomain).toBe(item.expectedDomain);
        expect(skillPackage?.context?.subdomain).toBe(item.expectedSubdomain);
        expect(skillPackage?.strategies?.[0]?.plan?.primaryBirimCodes).toEqual(item.expectedPrimaryCodes);

        const score = applyPrecedentApplicabilityScoring({
            rawText: item.rawText,
            primaryDomain: item.expectedDomain,
            userRole: item.userRole,
            contentFitScore: 90,
            result: {
                title: 'Yeni senaryo emsal kararı',
                ozet: item.resultText,
            },
        });

        expect(score.favorabilityTarget).toBe(item.expectedTarget);
        expect(score.precedentDirection).toBe(item.expectedDirection);
        expect(score.resultUse).toBe('supporting');
        expect(score.relevanceScore).toBeGreaterThanOrEqual(70);
    });
});
