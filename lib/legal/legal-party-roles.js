const PARTY_ROLE_TARGETS = {
    defense: [
        'sanik',
        'supheli',
        'mudafi',
        'mudafii',
    ],
    claimant: [
        'davaci',
        'basvuran',
        'alacakli',
        'musteki',
        'sikayetci',
        'sikayet eden',
        'magdur',
        'katilan',
        'mudahil',
        'suçtan zarar goren',
        'suctan zarar goren',
        'kamu',
    ],
    respondent: [
        'davali',
        'borclu',
        'itiraz eden',
        'karsi taraf',
    ],
};

const CRIMINAL_CONTEXT_REGEX = /\b(ceza|agir ceza|asliye ceza|tck|cmk|iddianame|kovusturma|sorusturma|mahkumiyet|beraat|sanik|supheli|mudafi|mudafii|magdur|musteki|katilan|suc|uyusturucu|hirsizlik|dolandiricilik|yaralama|tehdit|cinsel taciz)\b/;

export const normalizeLegalPartyRoleText = (value = '') => String(value || '')
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0131/g, 'i')
    .replace(/[^a-z0-9\s.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const hasAnyRoleToken = (text = '', tokens = []) =>
    tokens.some((token) => {
        const normalizedToken = normalizeLegalPartyRoleText(token);
        return normalizedToken && new RegExp(`\\b${normalizedToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text);
    });

const resolveExplicitRole = (role = '', domain = '') => {
    const normalizedRole = normalizeLegalPartyRoleText(role);
    if (!normalizedRole) return null;

    if (hasAnyRoleToken(normalizedRole, PARTY_ROLE_TARGETS.defense)) return 'defense';
    if (hasAnyRoleToken(normalizedRole, PARTY_ROLE_TARGETS.respondent)) return 'respondent';
    if (hasAnyRoleToken(normalizedRole, PARTY_ROLE_TARGETS.claimant)) return 'claimant';

    if (normalizedRole.includes('vekil')) {
        if (domain === 'ceza' && /(sanik|supheli|mudafi|mudafii)/.test(normalizedRole)) return 'defense';
        if (/(davaci|alacakli|musteki|sikayetci|magdur|katilan|basvuran)/.test(normalizedRole)) return 'claimant';
        if (/(davali|borclu)/.test(normalizedRole)) return 'respondent';
    }

    return null;
};

export const resolveLegalPartyRoleTarget = ({
    userRole = '',
    contextText = '',
    primaryDomain = '',
} = {}) => {
    const domain = normalizeLegalPartyRoleText(primaryDomain);
    const explicitTarget = resolveExplicitRole(userRole, domain);
    if (explicitTarget) {
        return {
            target: explicitTarget,
            source: 'explicit_role',
        };
    }

    const context = normalizeLegalPartyRoleText(contextText);
    if (!context) {
        return { target: 'neutral', source: 'none' };
    }

    const isCriminalContext = domain === 'ceza' || CRIMINAL_CONTEXT_REGEX.test(context);
    if (
        isCriminalContext
        && (/\b(sanik|supheli)\s+(mudafi|mudafii|vekili)\b/.test(context)
            || /\b(mudafi|mudafii)\b/.test(context))
    ) {
        return { target: 'defense', source: 'context_role' };
    }

    if (isCriminalContext && /\b(savunma|beraat|delil yetersizligi|supheden sanik yararlanir|kisisel kullanim|ticaret kasti)\b/.test(context)) {
        return { target: 'defense', source: 'context_criminal_defense' };
    }

    if (/\b(davaci|musteki|sikayetci|magdur|katilan|mudahil|basvuran|alacakli)\s+(vekili|lehine|tarafindan)\b/.test(context)) {
        return { target: 'claimant', source: 'context_role' };
    }

    if (/\b(davali|borclu)\s+(vekili|lehine|tarafindan)\b|\bdavanin reddi\b|\btakibin iptali\b/.test(context)) {
        return { target: 'respondent', source: 'context_role' };
    }

    return { target: 'neutral', source: 'none' };
};

export const getLegalPartyRoleOutcomeTerms = (target = 'neutral') => {
    if (target === 'defense') {
        return [
            'beraat',
            'delil yetersizligi',
            'supheden sanik yararlanir',
            'hukuka aykiri delil',
            'vasif degisikligi',
        ];
    }
    if (target === 'claimant') {
        return [
            'davanin kabulune',
            'talebin kabulune',
            'mahkumiyet',
            'tazminat',
            'alacagin tahsili',
        ];
    }
    if (target === 'respondent') {
        return [
            'davanin reddine',
            'talebin reddine',
            'borclu olmadiginin tespiti',
            'takibin iptali',
        ];
    }
    return [];
};

export const __testables = {
    PARTY_ROLE_TARGETS,
    CRIMINAL_CONTEXT_REGEX,
    resolveExplicitRole,
};
