import { describe, expect, it } from 'vitest';
import casesData from './fixtures/legal-search-golden-queries.json';
import * as verificationModule from '../lib/legal/legal-result-verification.js';

const applyStrictVerificationGate = verificationModule.applyStrictVerificationGate as (
    args: unknown,
) => any;
const cases = casesData as Array<{
    name: string;
    mustInclude: string[];
    mustExclude: string[];
}>;

describe('legal search golden queries', () => {
    it.each(cases)('$name rejects procedural shell matches', (item) => {
        const gate = applyStrictVerificationGate({
            results: [
                {
                    title: '8. Ceza Dairesi 2024/17463 E.',
                    documentText: 'Uyusturucu madde ticareti, fiziki takip, hassas terazi ve temyiz isteminin esastan reddi ile hukmun onanmasi.',
                },
            ],
            strategy: {
                mustInclude: item.mustInclude,
                mustExclude: item.mustExclude,
            },
        });

        expect(gate.results).toEqual([]);
        expect(gate.zeroResultReason).toBe('strict_gate');
    });
});
