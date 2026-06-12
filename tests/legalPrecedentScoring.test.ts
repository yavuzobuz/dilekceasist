// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck
import { describe, expect, it } from 'vitest';
import {
    applyPrecedentApplicabilityScoring,
    inferFavorabilityTarget,
} from '../lib/legal/legal-precedent-scoring.js';

const defenseContext = {
    rawText: 'Sanik hakkinda TCK 188 yerine TCK 191 uygulanmali, ticaret kasti ispatlanamadi, delil yetersizligi ve supheden sanik yararlanir.',
    querySeedText: 'uyusturucu ticareti kullanmak icin bulundurma tck 188 tck 191 ayrimi',
    legalSearchPacket: {
        primaryDomain: 'ceza',
        requiredConcepts: ['uyusturucu ticareti', 'TCK 188', 'TCK 191'],
        supportConcepts: ['ticaret kastinin ispatlanamamasi', 'delil yetersizligi'],
    },
    primaryDomain: 'ceza',
    userRole: 'sanik',
};

describe('legal precedent applicability scoring', () => {
    it('detects defense-favorable search intent for drug trade possession disputes', () => {
        expect(inferFavorabilityTarget(defenseContext)).toBe('defense');
    });

    it('normalizes Turkish party roles into claimant, respondent, and defense targets', () => {
        expect(inferFavorabilityTarget({
            primaryDomain: 'borclar',
            userRole: 'Davaci',
            rawText: 'alacak davasinda talebin kabulunu destekleyen emsal araniyor',
        })).toBe('claimant');

        expect(inferFavorabilityTarget({
            primaryDomain: 'borclar',
            userRole: 'Davali',
            rawText: 'davanin reddini destekleyen emsal araniyor',
        })).toBe('respondent');

        expect(inferFavorabilityTarget({
            primaryDomain: 'ceza',
            userRole: 'Sanik',
            rawText: 'savunma ve beraat lehine karar araniyor',
        })).toBe('defense');

        expect(inferFavorabilityTarget({
            primaryDomain: 'ceza',
            userRole: 'Magdur',
            rawText: 'sanigin mahkumiyetini destekleyen karar araniyor',
        })).toBe('claimant');

        expect(inferFavorabilityTarget({
            primaryDomain: 'ceza',
            userRole: 'Mudahil (Katilan)',
            rawText: 'katilan vekili olarak sanik aleyhine emsal araniyor',
        })).toBe('claimant');

        expect(inferFavorabilityTarget({
            primaryDomain: 'is_hukuku',
            rawText: 'isveren performans dusuklugu nedeniyle fesih oncesi savunma almamistir',
        })).toBe('neutral');
    });

    it('scores claimant and respondent civil outcomes in opposite directions', () => {
        const claimantScore = applyPrecedentApplicabilityScoring({
            rawText: 'Davaci alacak talebinin kabulunu istiyor.',
            primaryDomain: 'borclar',
            userRole: 'Davaci',
            contentFitScore: 88,
            result: {
                title: 'Hukuk karari',
                ozet: 'Davanin kabulune ve alacagin davalidan tahsiline karar verilmesi hukuka uygundur.',
            },
        });
        const respondentScore = applyPrecedentApplicabilityScoring({
            rawText: 'Davali davanin reddini savunuyor.',
            primaryDomain: 'borclar',
            userRole: 'Davali',
            contentFitScore: 88,
            result: {
                title: 'Hukuk karari',
                ozet: 'Davanin reddine karar verilmesi gerekirken kabulune karar verilmesi bozmayi gerektirmistir.',
            },
        });
        const adverseRespondentScore = applyPrecedentApplicabilityScoring({
            rawText: 'Davali davanin reddini savunuyor.',
            primaryDomain: 'borclar',
            userRole: 'Davali',
            contentFitScore: 88,
            result: {
                title: 'Hukuk karari',
                ozet: 'Davanin kabulune ve alacagin tahsiline karar verilmesi hukuka uygundur.',
            },
        });

        expect(claimantScore.favorabilityTarget).toBe('claimant');
        expect(claimantScore.precedentDirection).toBe('lehe');
        expect(claimantScore.resultUse).toBe('supporting');
        expect(respondentScore.favorabilityTarget).toBe('respondent');
        expect(respondentScore.precedentDirection).toBe('lehe');
        expect(respondentScore.resultUse).toBe('supporting');
        expect(adverseRespondentScore.precedentDirection).toBe('aleyhe');
        expect(adverseRespondentScore.resultUse).toBe('counter_precedent');
    });

    it('keeps high content fit but downranks conviction-affirming counter precedents', () => {
        const score = applyPrecedentApplicabilityScoring({
            ...defenseContext,
            contentFitScore: 95,
            result: {
                title: '8. Ceza Dairesi 2024/1882 E. 2024/5527 K.',
                ozet: 'Saniktan uyusturucu madde bulasikli hassas terazi ele gecirildigi, paketlenmis halde uyusturucu maddeler, tanik beyani ve tum dosya kapsami birlikte degerlendirildiginde sanigin uyusturucu madde ticareti sucu isledigi kabul edilmistir. Temyiz sebepleri yerinde gorulmemis, hukuka aykirilik gorulmediginden hukmun onanmasina karar verilmistir.',
            },
        });

        expect(score.contentFitScore).toBe(95);
        expect(score.precedentDirection).toBe('aleyhe');
        expect(score.resultUse).toBe('counter_precedent');
        expect(score.favorableApplicabilityScore).toBeLessThan(40);
        expect(score.relevanceScore).toBeLessThanOrEqual(45);
    });

    it('does not treat beraat bozma wording as defense-favorable', () => {
        const score = applyPrecedentApplicabilityScoring({
            ...defenseContext,
            contentFitScore: 63,
            result: {
                title: '10. Ceza Dairesi 2017/515 E. 2019/1243 K.',
                ozet: 'Sanik hakkinda uyusturucu madde ticareti yapma sucundan verilen beraat hukmu incelenmistir. Paketlenmis sekilde uyusturucu madde ile hassas terazi ele gecirilmesi karsisinda sanigin sucu sabit olup mahkumiyeti yerine beraatine karar verilmesi bozmayi gerektirmistir.',
            },
        });

        expect(score.precedentDirection).toBe('aleyhe');
        expect(score.favorableApplicabilityScore).toBeLessThan(40);
        expect(score.relevanceScore).toBeLessThan(45);
    });

    it('does not treat defense arguments listed under appeal reasons as accepted favorable holdings', () => {
        const score = applyPrecedentApplicabilityScoring({
            ...defenseContext,
            contentFitScore: 100,
            result: {
                title: '10. Ceza Dairesi 2024/6047 E. 2024/23177 K.',
                ozet: [
                    'Sanik ve müdafiinin temyiz sebepleri özetle; yeterli delil bulunmadigina, beraat karari verilmesi gerektigine, delil degerlendirmesinin hatali yapildigina iliskindir.',
                    'Ilk Derece Mahkemesinin ve Bolge Adliye Mahkemesinin, sucun vasfi ile subutuna, delillerin degerlendirilmesine iliskin takdirinde bir isabetsizlik bulunmadigi anlasilmakla sanik ve müdafiinin temyiz sebepleri yerinde gorulmemistir.',
                    'Asagida belirtilen disinda hükümde hukuka aykirilik tespit edilmemistir. Sadece TCK 188/4-b kapsaminda caminin faal olup olmadigi belirlenmediginden hükmün bozulmasina karar verilmistir.',
                ].join(' '),
            },
        });

        expect(score.precedentDirection).toBe('aleyhe');
        expect(score.resultUse).toBe('counter_precedent');
        expect(score.favorableSignals).not.toContain('beraat gerekir');
        expect(score.favorableApplicabilityScore).toBeLessThan(40);
    });

    it('does not score a collateral TCK 188/4-b bozma as a full defense-merits precedent', () => {
        const score = applyPrecedentApplicabilityScoring({
            ...defenseContext,
            contentFitScore: 100,
            result: {
                title: '20. Ceza Dairesi 2018/73 E. 2018/3924 K.',
                ozet: [
                    'Sanik mudafiinin usulune uygun arama karari olmadigina, maddenin kisisel kullanim sinirlari icinde kaldigina, sanik hakkinda beraat karari verilmesi gerektigine dair temyiz sebepleri incelenmistir.',
                    'Yapilan calismada tanigin saniklarin aracina bindigi, arac icerisinde 40 TL karsiliginda uyusturucu madde satin aldigi tespit edilmistir.',
                    'Uyusturucu satisinin arac icerisinde gerceklesmesi ve aracin TCK 188/4-b bendinde belirtilen umumi yerlerden olmamasi karsisinda bu bendin uygulanamayacaginin gozetilmemesi nedeniyle hükmün bozulmasina karar verilmistir.',
                    'Aracta paketlemede kullanildigi degerlendirilen aluminyum folyo ve senet kagidi ele gecirilmistir.',
                ].join(' '),
            },
        });

        expect(score.precedentDirection).not.toBe('lehe');
        expect(score.resultUse).not.toBe('supporting');
        expect(score.favorableSignals).not.toContain('beraat gerekir');
        expect(score.favorableApplicabilityScore).toBeLessThan(60);
    });

    it('marks real TCK 191 or delil yetersizligi decisions as defense supporting when content also matches', () => {
        const score = applyPrecedentApplicabilityScoring({
            ...defenseContext,
            contentFitScore: 94,
            result: {
                title: 'Ceza karari',
                ozet: 'Sanigin uyusturucu madde ticareti yaptigina dair kesin ve somut delil bulunmadigi, ticaret kastinin ispatlanamadigi, eylemin kullanmak icin uyusturucu madde bulundurma TCK 191 kapsaminda kaldigi ve supheden sanik yararlanir ilkesi geregi mahkumiyet hukmunun bozulmasi gerektigi degerlendirilmistir.',
            },
        });

        expect(score.precedentDirection).toBe('lehe');
        expect(score.resultUse).toBe('supporting');
        expect(score.favorableApplicabilityScore).toBeGreaterThanOrEqual(60);
        expect(score.relevanceScore).toBeGreaterThanOrEqual(70);
    });
});
