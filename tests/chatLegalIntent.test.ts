import { describe, expect, it } from 'vitest';
import {
    buildLegalResearchBatchMessage,
    detectLegalSearchIntent,
    detectWebSearchIntent,
    hasLegalSearchOptOutIntent,
    parseLegalResearchBatchMessage,
} from '../src/lib/legal/chatLegalIntent';

describe('chat legal intent', () => {
    it('detects explicit legal search phrases deterministically', () => {
        expect(detectLegalSearchIntent('emsal ara')).toBe(true);
        expect(detectLegalSearchIntent('İçtihat bul')).toBe(true);
        expect(detectLegalSearchIntent('derin araştır')).toBe(true);
        expect(detectLegalSearchIntent('karar bul')).toBe(true);
        expect(detectLegalSearchIntent('Yargıtay karar')).toBe(true);
        expect(detectLegalSearchIntent('normal sohbet metni')).toBe(false);
    });

    it('honors explicit web-only opt-out over legal search words', () => {
        const message = 'Sadece web aramasi yap. Emsal karar aramasi yapma, yalnizca internet kaynakli guncel bilgi topla.';

        expect(detectWebSearchIntent(message)).toBe(true);
        expect(hasLegalSearchOptOutIntent(message)).toBe(true);
        expect(detectLegalSearchIntent(message)).toBe(false);
    });

    it('does not treat negated precedent search commands as legal intent', () => {
        expect(detectLegalSearchIntent('emsal karar aramasi yapma')).toBe(false);
        expect(detectLegalSearchIntent('Yargitay kararlarini arama, sadece webden bak')).toBe(false);
    });

    it('does not treat positive semantic search wording as legal opt-out', () => {
        const message = [
            'Bu belgeleri birlikte analiz et.',
            'Emsal karar ara; manuel daire kurul filtresi kullanmadan semantik arama yap.',
        ].join(' ');

        expect(hasLegalSearchOptOutIntent(message)).toBe(false);
        expect(detectLegalSearchIntent(message)).toBe(true);
    });

    it('formats a legal research batch message with card-like result blocks', () => {
        const message = buildLegalResearchBatchMessage([
            {
                title: '3. Hukuk Dairesi',
                daire: '3. Hukuk Dairesi',
                esasNo: '2024/10',
                kararNo: '2024/20',
                tarih: '01.01.2024',
                documentUrl: 'https://example.com/karar-1',
            },
        ]);

        expect(message).toContain('legal_research_batch');
        expect(message).toContain('3. Hukuk Dairesi');
        expect(message).toContain('E. 2024/10');
        expect(message).toContain('K. 2024/20');
        expect(message).toContain('[Kaynak ↗](https://example.com/karar-1)');
    });

    it('returns an empty batch message when there are no results', () => {
        expect(buildLegalResearchBatchMessage([])).toBe('');
    });

    it('parses a batch message back into structured cards', () => {
        const message = buildLegalResearchBatchMessage([
            {
                title: 'Danistay 6. Daire Karari',
                daire: '6. Daire',
                esasNo: '2024/100',
                kararNo: '2024/200',
                tarih: '02.02.2024',
                sourceUrl: 'https://example.com/danistay/1',
            },
        ]);

        expect(parseLegalResearchBatchMessage(message)).toEqual([
            {
                title: 'Danistay 6. Daire Karari',
                daire: '6. Daire',
                esasNo: '2024/100',
                kararNo: '2024/200',
                tarih: '02.02.2024',
                sourceUrl: 'https://example.com/danistay/1',
            },
        ]);
    });
});
