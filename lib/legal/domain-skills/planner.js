import { detectDomainFromText } from '../legal-domain-strategies.js';
import { DOMAIN_PRIORITY, DOMAIN_RULES } from './registry.js';
import { buildGenericPackage, dedupeStrings, normalizeSkillText, resolveQueryMode } from './shared.js';

const getMatchScore = (normalizedText = '', regexList = []) =>
    (Array.isArray(regexList) ? regexList : []).reduce((score, regex) => {
        if (!(regex instanceof RegExp)) return score;
        return regex.test(normalizedText) ? score + 1 : score;
    }, 0);

const buildContextWindows = (normalizedText = '') => {
    const words = normalizeSkillText(normalizedText).split(/\s+/).filter(Boolean);
    if (words.length === 0) {
        return {
            affirmativeText: '',
            excludedText: '',
        };
    }

    const excludedIndexes = new Set();
    words.forEach((word, index) => {
        if (!['degil', 'haric', 'disinda'].includes(word)) return;
        const start = Math.max(0, index - 10);
        const end = index;
        for (let cursor = start; cursor <= end; cursor += 1) {
            excludedIndexes.add(cursor);
        }
    });

    return {
        affirmativeText: words.filter((_, index) => !excludedIndexes.has(index)).join(' '),
        excludedText: words.filter((_, index) => excludedIndexes.has(index)).join(' '),
    };
};

const termAppears = (text = '', term = '') => {
    const normalizedTerm = normalizeSkillText(term);
    if (!normalizedTerm || normalizedTerm.length < 3) return false;
    return ` ${text} `.includes(` ${normalizedTerm} `) || text.includes(normalizedTerm);
};

const countTermMatches = (text = '', terms = []) =>
    dedupeStrings(terms, { max: 24 }).filter((term) => termAppears(text, term)).length;

const scoreVariant = (variant = {}, { affirmativeText = '', excludedText = '' } = {}) => {
    if (!variant) return 0;

    const regexHit = variant.when instanceof RegExp && variant.when.test(affirmativeText) ? 8 : 0;
    const retrievalScore = countTermMatches(affirmativeText, variant.retrieval || []) * 5;
    const supportScore = countTermMatches(affirmativeText, variant.support || []) * 3;
    const mustScore = countTermMatches(affirmativeText, variant.must || []) * 5;
    const clauseScore = countTermMatches(affirmativeText, variant.clauses || []) * 2;

    const excludedPenalty = (
        countTermMatches(excludedText, variant.retrieval || []) * 6
        + countTermMatches(excludedText, variant.support || []) * 4
        + countTermMatches(excludedText, variant.must || []) * 6
        + (variant.when instanceof RegExp && variant.when.test(excludedText) ? 10 : 0)
    );

    return regexHit + retrievalScore + supportScore + mustScore + clauseScore - excludedPenalty;
};

const selectDomainRule = (rawText = '') => {
    const normalizedText = normalizeSkillText(rawText);
    const contextWindows = buildContextWindows(normalizedText);
    const hasCoreIdareSignal = /\b(imar plani|yapi ruhsati|ruhsat iptali|yikim karari|encumen)\b/i.test(contextWindows.affirmativeText)
        || /\b(kamu ihale|ihaleden yasaklama|ihalelere katilmaktan yasaklama|gecici teminat|sozlesmeye davet|4734|4735)\b/i.test(contextWindows.affirmativeText)
        || (/\bbelediye\b/i.test(contextWindows.affirmativeText) && /\b(imar|ruhsat|yikim|ihale|teminat|yasaklama)\b/i.test(contextWindows.affirmativeText));
    const hasStrongAnayasaSignal = /\b(anayasa mahkemesi|bireysel basvuru|norm denetimi|kanun iptali|anayasaya aykirilik|makul sure)\b/i.test(contextWindows.affirmativeText)
        || /\baym\b/i.test(contextWindows.affirmativeText);
    const hasCorporateTicaretSignal = /\b(ttk|anonim sirket|genel kurul|pay sahipligi|cagri usulsuzlugu|hazir bulunanlar listesi)\b/i.test(contextWindows.affirmativeText);
    const hasConstructionContractSignal = /\b(arsa payi karsiligi insaat|kat karsiligi insaat|yuklenici|muteahhit|eksik ifa|eksik imalat|ayipli is|gecikme tazminati|gec teslim)\b/i.test(contextWindows.affirmativeText);
    const hasMurisMuvazaasiSignal = /\bmuris muvazaasi\b/i.test(contextWindows.affirmativeText);
    const hasMurisTapuRemedySignal = /\b(tapu iptali|tescil|tapu kaydi|tapu sicili|tapu senedi|tapu akit|tasinmaz|tarla|daire)\b/i.test(contextWindows.affirmativeText);
    const hasInheritanceRemedySignal = /\b(tenkis|sakli pay|miras payi|tereke|vasiyetname|veraset|mirasin reddi|reddi miras|paylasim)\b/i.test(contextWindows.affirmativeText);
    const hasTapuMurisSignal = hasMurisMuvazaasiSignal
        && hasMurisTapuRemedySignal
        && !hasInheritanceRemedySignal;
    const hasMirasMurisSignal = hasMurisMuvazaasiSignal
        && hasInheritanceRemedySignal;
    const publicServiceIdareSignal =
        /\b(idare mahkemesi|tam yargi|hizmet kusuru|memur|rektorluk|universite|gecici gorevlendirme)\b/i.test(normalizedText) &&
        /\b(mobbing|psikolojik taciz|bezdiri|gorevden alma|disiplin)\b/i.test(normalizedText);

    if (hasConstructionContractSignal && DOMAIN_RULES.borclar) {
        return {
            domainKey: 'borclar',
            rule: DOMAIN_RULES.borclar,
            score: 999,
        };
    }

    if ((publicServiceIdareSignal || (hasCoreIdareSignal && !hasStrongAnayasaSignal)) && DOMAIN_RULES.idare) {
        return {
            domainKey: 'idare',
            rule: DOMAIN_RULES.idare,
            score: 999,
        };
    }

    if (hasTapuMurisSignal && DOMAIN_RULES.gayrimenkul) {
        return {
            domainKey: 'gayrimenkul',
            rule: DOMAIN_RULES.gayrimenkul,
            score: 998,
        };
    }

    if (hasMirasMurisSignal && DOMAIN_RULES.miras) {
        return {
            domainKey: 'miras',
            rule: DOMAIN_RULES.miras,
            score: 998,
        };
    }

    if (hasCorporateTicaretSignal && !hasCoreIdareSignal && DOMAIN_RULES.ticaret) {
        return {
            domainKey: 'ticaret',
            rule: DOMAIN_RULES.ticaret,
            score: 998,
        };
    }

    const scored = DOMAIN_PRIORITY
        .map((domainKey) => {
            const rule = DOMAIN_RULES[domainKey];
            if (!rule) return null;

            const detectionScore = getMatchScore(contextWindows.affirmativeText, rule.detection);
            const variantScore = (Array.isArray(rule.variants) ? rule.variants : []).reduce((total, variant) => (
                variant?.when instanceof RegExp && variant.when.test(contextWindows.affirmativeText) ? total + 2 : total
            ), 0);

            return {
                domainKey,
                rule,
                score: detectionScore + variantScore,
            };
        })
        .filter(Boolean)
        .sort((left, right) => right.score - left.score);

    if (scored[0]?.score > 0) return scored[0];

    const fallbackDomain = detectDomainFromText(rawText);
    return fallbackDomain && DOMAIN_RULES[fallbackDomain]
        ? { domainKey: fallbackDomain, rule: DOMAIN_RULES[fallbackDomain], score: 0 }
        : null;
};

const selectVariant = (normalizedText = '', rule = null) => {
    const variants = Array.isArray(rule?.variants) ? rule.variants : [];
    const contextWindows = buildContextWindows(normalizedText);
    if (!contextWindows.excludedText) {
        return variants.find((variant) => variant?.when instanceof RegExp && variant.when.test(contextWindows.affirmativeText))
            || rule?.defaultVariant
            || null;
    }

    const scored = variants
        .map((variant, index) => ({
            variant,
            index,
            score: scoreVariant(variant, contextWindows),
        }))
        .filter((item) => item.score > 0)
        .sort((left, right) => right.score - left.score || left.index - right.index);

    return scored[0]?.variant || rule?.defaultVariant || null;
};

export const detectSkillDomain = (rawText = '') => selectDomainRule(rawText)?.domainKey || null;

export const buildDocDrivenSkillPackage = ({
    rawText = '',
    preferredSource = 'all',
} = {}) => {
    const selected = selectDomainRule(rawText);
    if (!selected?.rule) return null;

    const normalizedText = normalizeSkillText(rawText);
    const queryMode = resolveQueryMode(rawText);
    const variant = selectVariant(normalizedText, selected.rule);
    if (!variant) return null;

    const domain = selected.domainKey;
    const rule = selected.rule;
    const negativeConcepts = dedupeStrings([
        ...(rule.negative || []),
        ...(variant.negative || []),
    ], { max: 16 });
    const evidenceConcepts = dedupeStrings([
        ...(rule.evidence || []),
        ...(variant.evidence || []),
    ], { max: 16 });
    const suggestedCourt = '';
    const decisionType = String(variant.decisionType || '').trim();
    const strictResultMode = Boolean(
        rule.strictResultMode
        || ['long_fact', 'document_style', 'case_file'].includes(queryMode)
    );

    return buildGenericPackage({
        rawText,
        domain,
        label: rule.label,
        profiles: rule.profiles,
        sources: rule.sources,
        negative: negativeConcepts,
        principles: rule.principles,
        evidence: evidenceConcepts,
        variant,
        queryMode,
        preferredSource,
        strictResultMode,
        suggestedCourt,
        subdomain: variant.subdomain || `${domain}_genel`,
        decisionType,
        allowEvidenceAsCore: Boolean(variant.allowEvidenceAsCore),
        rulePrimaryBirimCodes: rule.primaryBirimCodes || [],
        ruleSecondaryBirimCodes: rule.secondaryBirimCodes || [],
    });
};
