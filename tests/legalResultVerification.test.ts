import { describe, expect, it } from 'vitest';
import * as verificationModule from '../lib/legal/legal-result-verification.js';

const applyStrictVerificationGate = verificationModule.applyStrictVerificationGate as (
    args: unknown,
) => any;
const verifyLegalHolding = verificationModule.verifyLegalHolding as (args: unknown) => any;
const verifyLegalEvidenceSpans = verificationModule.verifyLegalEvidenceSpans as (args: unknown) => any;

describe('legal result verification', () => {
    it('accepts full text that includes every mustInclude phrase and no mustExclude phrase', () => {
        const result = verifyLegalHolding({
            documentText: 'Sanik hakkinda TCK 43/1 zincirleme suc hukumleri uygulanamaz. Uyusturucu ticareti tek eylem olarak tartisilmistir.',
            strategy: {
                mustInclude: ['TCK 43/1', 'zincirleme suç', 'tek eylem', 'uyusturucu ticareti'],
                mustExclude: ['hassas terazi yoklugu'],
            },
        });

        expect(result).toMatchObject({
            verified: true,
            missingMustInclude: [],
            excludedHits: [],
        });
    });

    it('rejects procedural shell or trade-sufficiency decisions that lack the requested holding', () => {
        const gate = applyStrictVerificationGate({
            results: [
                {
                    title: '8. Ceza Dairesi 2024/17463 E.',
                    documentText: 'Uyusturucu madde ticareti, fiziki takip, hassas terazi ve temyiz isteminin esastan reddi ile hukmun onanmasi.',
                },
            ],
            strategy: {
                mustInclude: ['TCK 43/1', 'zincirleme suc', 'tek eylem'],
                mustExclude: [],
            },
        });

        expect(gate.results).toEqual([]);
        expect(gate.zeroResultReason).toBe('strict_gate');
        expect(gate.verifiedCount).toBe(0);
    });

    it('rejects a decision when a mustExclude phrase is present', () => {
        const result = verifyLegalHolding({
            documentText: 'TCK 43/1 zincirleme suc tartisilmistir ancak karar hassas terazi yoklugu savunmasina dayanmaktadir.',
            strategy: {
                mustInclude: ['TCK 43/1', 'zincirleme suc'],
                mustExclude: ['hassas terazi yoklugu'],
            },
        });

        expect(result.verified).toBe(false);
        expect(result.excludedHits).toEqual(['hassas terazi yoklugu']);
    });

    it('extracts must, statute, favorability, and forbidden spans per top result', () => {
        const verification = verifyLegalEvidenceSpans({
            results: [
                {
                    documentId: 'doc-1',
                    documentText: 'TTK 445 ve TTK 446 kapsaminda genel kurul karari iptali, cagri usulsuzlugu ve pay sahipligi tartisilmis; davanin kabulune karar verilmistir.',
                },
                {
                    documentId: 'doc-2',
                    summaryText: 'Usuli ret karari olup marka uyusmazligi degildir.',
                },
            ],
            mustConcepts: ['genel kurul karari iptali', 'cagri usulsuzlugu', 'pay sahipligi'],
            statutes: ['TTK 445', 'TTK 446'],
            favorabilityConcepts: ['kabul'],
            forbiddenConcepts: ['marka'],
        });

        expect(verification.results[0]).toMatchObject({
            documentId: 'doc-1',
            missingMustConcepts: [],
            resultDirection: 'favorable',
        });
        expect(verification.results[0].matchedMustConceptSpans).toHaveLength(3);
        expect(verification.results[0].matchedStatuteSpans).toHaveLength(2);
        expect(verification.results[0].matchedFavorabilitySpans[0].concept).toBe('kabul');
        expect(verification.results[1].forbiddenLeakSpans[0].concept).toBe('marka');
        expect(verification.results[1].missingMustConcepts).toEqual([
            'genel kurul karari iptali',
            'cagri usulsuzlugu',
            'pay sahipligi',
        ]);
    });
});
