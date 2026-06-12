import { resolveLegalPartyRoleTarget } from './legal-party-roles.js';

const clampScore = (value = 0) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(100, Math.round(numeric)));
};

export const normalizePrecedentScoringText = (value = '') =>
    String(value || '')
        .toLocaleLowerCase('tr-TR')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\u0131/g, 'i')
        .replace(/[^a-z0-9\s./-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

const getPacketText = (packet = null) => [
    packet?.primaryDomain,
    packet?.caseType,
    packet?.coreIssue,
    packet?.searchSeedText,
    ...(Array.isArray(packet?.requiredConcepts) ? packet.requiredConcepts : []),
    ...(Array.isArray(packet?.supportConcepts) ? packet.supportConcepts : []),
    ...(Array.isArray(packet?.evidenceConcepts) ? packet.evidenceConcepts : []),
    ...(Array.isArray(packet?.negativeConcepts) ? packet.negativeConcepts : []),
    ...(Array.isArray(packet?.searchVariants)
        ? packet.searchVariants.map((variant) => variant?.query || '')
        : []),
].filter(Boolean).join(' ');

const getDecisionText = (result = {}) => [
    result?.title,
    result?.daire,
    result?.mahkeme,
    result?.courtType,
    result?.ozet,
    result?.snippet,
    result?.summary,
    result?.summaryText,
    result?.metadataText,
    result?.selectionReason,
    result?.matchReason,
    ...(Array.isArray(result?.matchHighlights) ? result.matchHighlights : []),
    ...(Array.isArray(result?.matchedRequiredConcepts) ? result.matchedRequiredConcepts : []),
    ...(Array.isArray(result?.matchedSupportConcepts) ? result.matchedSupportConcepts : []),
    ...(Array.isArray(result?.matchedEvidenceConcepts) ? result.matchedEvidenceConcepts : []),
].filter(Boolean).join(' ');

export const normalizeFavorabilityTargetFromText = (value = '', domainValue = '') => {
    const text = normalizePrecedentScoringText(value);
    const domain = normalizePrecedentScoringText(domainValue);
    if (!text) return 'neutral';

    return resolveLegalPartyRoleTarget({
        userRole: text,
        primaryDomain: domain,
    }).target;
};

export const inferFavorabilityTarget = ({
    rawText = '',
    querySeedText = '',
    legalSearchPacket = null,
    primaryDomain = '',
    userRole = '',
} = {}) => {
    const domain = normalizePrecedentScoringText(primaryDomain || legalSearchPacket?.primaryDomain || '');
    const haystack = normalizePrecedentScoringText([
        rawText,
        querySeedText,
        getPacketText(legalSearchPacket),
        userRole,
    ].filter(Boolean).join(' '));
    const roleTarget = resolveLegalPartyRoleTarget({
        userRole,
        contextText: haystack,
        primaryDomain: domain,
    }).target;
    if (roleTarget !== 'neutral') return roleTarget;

    if (
        domain === 'ceza' &&
        /(sanik|supheli|mudafii|savunma|lehe|beraat|delil yetersiz|supheden sanik|tck 191|kullanmak icin|kisisel kullanim|ticaret kasti|ispatlanamam|vasif degisikligi)/.test(haystack)
    ) {
        return 'defense';
    }

    const textTarget = normalizeFavorabilityTargetFromText(haystack, domain);
    if (textTarget !== 'neutral') return textTarget;

    return 'neutral';
};

const collectDefenseSignals = (text = '') => {
    const favorable = [];
    const adverse = [];
    const meritsText = stripAppealClaimNoise(text);

    const addIf = (condition, bucket, label, weight) => {
        if (condition) bucket.push({ label, weight });
    };

    addIf(/beraat hukm\w*.*onan/.test(meritsText), favorable, 'beraat onama', 30);
    addIf(/beraatine karar verilmesi gerek|beraat karari verilmesi gerek/.test(meritsText), favorable, 'beraat gerekir', 32);
    addIf(/mahkumiyet\w*.*bozulmas/.test(meritsText), favorable, 'mahkumiyet bozma', 26);
    addIf(/delil yetersiz|yeterli delil bulunmad|kesin ve somut delil bulunmad/.test(meritsText), favorable, 'delil yetersizligi', 18);
    addIf(/supheden sanik yararlan/.test(meritsText), favorable, 'supheden sanik yararlanir', 22);
    addIf(/ticaret kasti.*ispatlanama|ticari kast.*ispatlanama/.test(meritsText), favorable, 'ticaret kasti ispatlanamadi', 20);
    addIf(/tck 191|kullanmak icin uyusturucu madde bulundurma|kisisel kullanim/.test(meritsText), favorable, 'TCK 191/kisisel kullanim', 14);
    addIf(/hukuka aykiri delil|arama karar.*hukuka aykiri|teshis.*hukuka aykiri/.test(meritsText), favorable, 'hukuka aykiri delil', 14);

    addIf(/mahkumiyeti yerine beraatine karar verilmesi.*boz|beraatine karar verilmesi.*bozmayi gerektirmis/.test(text), adverse, 'beraatin aleyhe bozulmasi', 42);
    addIf(/mahkumiyet\w*.*onan|hukum\w*.*onan|hukumlerin onanmasina|hukumun onanmasina/.test(text), adverse, 'mahkumiyet onama', 34);
    addIf(/temyiz istem\w*.*esastan redd|temyiz sebepleri.*yerinde gorulmemis/.test(text), adverse, 'sanik temyizi reddi', 24);
    addIf(/(sucun vasfi ile subutuna|delillerin degerlendirilmesine).*isabetsizlik bulunmadigi.*temyiz sebepleri yerinde gorulmemis/.test(text), adverse, 'savunma cekirdegi reddedildi', 38);
    addIf(/asagida belirtilen disinda.*hukuka aykirilik tespit edilmemis/.test(text), adverse, 'bozma tali hukuka aykirilikla sinirli', 22);
    addIf(/ticaret yaptigina dair kabulde.*isabetsizlik bulunmad|satis amacli bulundurduguna dair kabulde.*isabetsizlik bulunmad/.test(text), adverse, 'ticaret kabulunde isabetsizlik yok', 28);
    addIf(/sanigin.*uyusturucu madde ticareti.*isledig|sucunun.*subut buldug|ticaret amaci ile hareket ettigini goster/.test(text), adverse, 'ticaret sucu sabit', 24);
    addIf(/tanik.*para verdig|fiziki takip.*alisveris|sanigin.*madde verdig/.test(text), adverse, 'dogrudan satis/alisveris olgusu', 12);
    addIf(/hassas terazi|paketleme|satis hazir|ayri ayri paketlenmis/.test(text), adverse, 'ticaret delili olgulari', 8);

    return { favorable, adverse };
};

const stripAppealClaimNoise = (text = '') =>
    String(text || '')
        .replace(/temyiz sebepleri[^.]{0,1200}?(iliskindir|belirlenerek|gerekce)/g, ' ')
        .replace(/temyiz dilekcesinde[^.]{0,1200}?(iliskindir|belirlenerek|gerekce)/g, ' ')
        .replace(/mudafiinin[^.]{0,1200}?(beraat|yeterli delil|kisisel kullanim|hukuka aykiri|delil bulunmad)[^.]{0,1200}?temyiz sebeplerinin[^.]{0,500}?belirlenerek/g, ' ')
        .replace(/sanik[^.]{0,1200}?mudafiinin[^.]{0,1200}?(beraat|yeterli delil|kisisel kullanim|hukuka aykiri|delil bulunmad)[^.]{0,1200}?dair/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

const scoreDefenseApplicability = (text = '') => {
    const { favorable, adverse } = collectDefenseSignals(text);
    const favorableWeight = favorable.reduce((sum, item) => sum + item.weight, 0);
    const adverseWeight = adverse.reduce((sum, item) => sum + item.weight, 0);
    let score = 45 + favorableWeight - adverseWeight;

    if (favorableWeight >= 40 && adverseWeight < 25) score += 8;
    if (adverseWeight >= 40 && favorableWeight < 30) score -= 8;

    score = clampScore(score);

    let direction = 'notr';
    if (score >= 60) direction = 'lehe';
    else if (score <= 35) direction = 'aleyhe';
    else if (favorableWeight > 0 || adverseWeight > 0) direction = 'karma';

    return {
        score,
        direction,
        favorableSignals: favorable.map((item) => item.label),
        adverseSignals: adverse.map((item) => item.label),
    };
};

const scoreGenericApplicability = (text = '', target = 'neutral') => {
    if (target === 'neutral') {
        return {
            score: 50,
            direction: 'notr',
            favorableSignals: [],
            adverseSignals: [],
        };
    }

    const claimantSignals = [
        { pattern: /davanin kabulune|davanin kabul edil|talebin\w* kabul|talebin\w* kabulune|talep\w* kabul edil/, label: 'dava/talep kabul', weight: 28 },
        { pattern: /alacag\w*.*tahsil|tazminata hukmed|tazminat\w*.*tahsil/, label: 'tahsil/tazminat', weight: 22 },
        { pattern: /itirazin iptali|takibin devami|iptaline karar verilmesi gerek/, label: 'talep sonucu kabul', weight: 18 },
        { pattern: /ise iade|feshin gecersiz|ise baslatmama tazminat/, label: 'ise iade/fesih gecersizligi', weight: 18 },
        { pattern: /davanin reddine karar verilmesi.*isabetsiz|davanin reddi.*isabetsiz|ret karari.*boz/, label: 'red bozma', weight: 18 },
    ];
    const respondentSignals = [
        { pattern: /davanin reddine|davanin reddi|talebin reddi|talep.*redd|reddine karar verilmesi gerek/, label: 'dava/talep red', weight: 30 },
        { pattern: /kabulune karar verilmesi.*boz|davanin kabul.*boz|talebin kabul.*boz/, label: 'kabul bozma', weight: 24 },
        { pattern: /takibin iptali|itirazin iptali davasinin reddi|borclu olmadiginin tespit/, label: 'davalinin savunmasi kabul', weight: 20 },
        { pattern: /haczedilemezlik sikayetinin kabul|meskeniyet.*kabul|haczin kaldiril/, label: 'icra borclusu savunmasi kabul', weight: 24 },
        { pattern: /temyiz istem\w*.*redd|hukum\w*.*onan|onanmasina/, label: 'red/onama sonucu', weight: 10 },
    ];
    const collect = (signals) => signals.filter((signal) => signal.pattern.test(text));
    const favorable = collect(target === 'claimant' ? claimantSignals : respondentSignals);
    const adverse = collect(target === 'claimant' ? respondentSignals : claimantSignals);
    const favorableWeight = favorable.reduce((sum, signal) => sum + signal.weight, 0);
    const adverseWeight = adverse.reduce((sum, signal) => sum + signal.weight, 0);
    let score = 50 + favorableWeight - adverseWeight;

    score = clampScore(score);
    return {
        score,
        direction: score >= 60 ? 'lehe' : (score <= 35 ? 'aleyhe' : 'karma'),
        favorableSignals: favorable.map((signal) => signal.label),
        adverseSignals: adverse.map((signal) => signal.label),
    };
};

export const scorePrecedentApplicability = ({
    result = {},
    contentFitScore = 0,
    target = 'neutral',
} = {}) => {
    const text = normalizePrecedentScoringText(getDecisionText(result));
    const fit = clampScore(contentFitScore);
    const applicability = target === 'defense'
        ? scoreDefenseApplicability(text)
        : scoreGenericApplicability(text, target);

    let finalScore = fit;
    if (target !== 'neutral') {
        finalScore = clampScore((fit * 0.45) + (applicability.score * 0.55));
        if (applicability.score < 60) finalScore = Math.min(finalScore, 59);
        if (applicability.score <= 35) finalScore = Math.min(finalScore, 45);
        if (fit < 75 && applicability.score >= 60) finalScore = Math.min(finalScore, 74);
    }

    return {
        relevanceScore: finalScore,
        contentFitScore: fit,
        favorableApplicabilityScore: applicability.score,
        precedentDirection: applicability.direction,
        favorabilityTarget: target,
        resultUse: applicability.score >= 60
            ? 'supporting'
            : (applicability.score <= 35 ? 'counter_precedent' : 'risk_or_mixed'),
        favorableSignals: applicability.favorableSignals,
        adverseSignals: applicability.adverseSignals,
    };
};

export const applyPrecedentApplicabilityScoring = ({
    result = {},
    contentFitScore = 0,
    rawText = '',
    querySeedText = '',
    legalSearchPacket = null,
    primaryDomain = '',
    userRole = '',
} = {}) => {
    const target = inferFavorabilityTarget({
        rawText,
        querySeedText,
        legalSearchPacket,
        primaryDomain,
        userRole,
    });

    return scorePrecedentApplicability({
        result,
        contentFitScore,
        target,
    });
};

export const __testables = {
    clampScore,
    collectDefenseSignals,
    scoreDefenseApplicability,
    normalizeFavorabilityTargetFromText,
};
