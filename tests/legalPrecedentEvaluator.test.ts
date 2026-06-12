// @ts-nocheck
import { describe, expect, it, vi } from 'vitest';

vi.mock('../backend/gemini/_shared.js', () => ({
    GEMINI_MODEL_NAME: 'test-model',
    getGeminiClient: () => {
        throw new Error('gemini unavailable');
    },
}));

describe('legal precedent evaluator deterministic fallback', () => {
    it('normalizes Turkish roles and groups decisions when AI evaluation fails', async () => {
        const { evaluatePrecedents } = await import('../backend/gemini/legal-precedent-evaluator.js');

        const result = await evaluatePrecedents({
            userRole: 'Sanik',
            caseContext: 'Sanik lehine beraat ve delil yetersizligi emsali araniyor.',
            decisions: [
                {
                    documentId: 'supporting-defense',
                    title: 'Ceza karari',
                    ozet: 'Kesin ve somut delil bulunmadigi icin beraat karari verilmesi gerektigi belirtilmistir.',
                },
                {
                    documentId: 'counter-defense',
                    title: 'Ceza karari',
                    ozet: 'Sanigin mahkumiyet hukmunun onanmasina karar verilmistir.',
                },
            ],
        });

        expect(result.groups.davali_lehine.map((item) => item.documentId)).toContain('supporting-defense');
        expect(result.groups.davaci_lehine.map((item) => item.documentId)).toContain('counter-defense');
        expect(result.evaluated[0]._evaluation.category).toBe('davali_lehine');
        expect(result._metadata.error).toBe('gemini unavailable');
    });
});
