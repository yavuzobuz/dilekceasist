import { describe, expect, it } from 'vitest';
import {
    resolveLegalPartyRoleTarget,
    normalizeLegalPartyRoleText,
} from '../lib/legal/legal-party-roles.js';

describe('legal party role normalization', () => {
    it('maps Turkish criminal party roles to the correct search side', () => {
        expect(resolveLegalPartyRoleTarget({ userRole: 'Sanık', primaryDomain: 'ceza' }).target).toBe('defense');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Şüpheli', primaryDomain: 'ceza' }).target).toBe('defense');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Müdafi', primaryDomain: 'ceza' }).target).toBe('defense');

        expect(resolveLegalPartyRoleTarget({ userRole: 'Mağdur', primaryDomain: 'ceza' }).target).toBe('claimant');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Müşteki / Şikayetçi', primaryDomain: 'ceza' }).target).toBe('claimant');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Müdahil (Katılan)', primaryDomain: 'ceza' }).target).toBe('claimant');
    });

    it('maps civil, administrative and enforcement party roles without criminal drift', () => {
        expect(resolveLegalPartyRoleTarget({ userRole: 'Davacı', primaryDomain: 'is_hukuku' }).target).toBe('claimant');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Başvuran', primaryDomain: 'idare' }).target).toBe('claimant');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Alacaklı', primaryDomain: 'icra' }).target).toBe('claimant');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Davalı', primaryDomain: 'borclar' }).target).toBe('respondent');
        expect(resolveLegalPartyRoleTarget({ userRole: 'Borçlu', primaryDomain: 'icra' }).target).toBe('respondent');
    });

    it('does not treat labor defense-right wording as a criminal defendant role', () => {
        const target = resolveLegalPartyRoleTarget({
            primaryDomain: 'is_hukuku',
            contextText: 'İşveren performans düşüklüğü nedeniyle fesih öncesi işçinin savunmasını almamıştır.',
        });

        expect(target.target).toBe('neutral');
        expect(normalizeLegalPartyRoleText('Müşteki / Şikayetçi')).toBe('musteki sikayetci');
    });
});
