import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const chatPageMocks = vi.hoisted(() => ({
    searchLegalFromIntent: vi.fn(),
    streamChatResponse: vi.fn(),
    analyzeDocuments: vi.fn(),
    performWebSearch: vi.fn(),
    generatePetition: vi.fn(),
    searchLegalDecisionsDetailed: vi.fn(),
}));

vi.mock('../components/Header', () => ({
    Header: () => <div>Header</div>,
}));

vi.mock('../components/Footer', () => ({
    Footer: () => <div>Footer</div>,
}));

vi.mock('../components/ChatView', () => ({
    ChatView: ({
        messages,
        onSendMessage,
    }: {
        messages: Array<{ role: string; text: string }>;
        onSendMessage: (message: string, files?: File[]) => void;
    }) => (
        <div>
            <button type="button" onClick={() => onSendMessage('emsal ara kira temerrut tahliye')}>
                Send Legal
            </button>
            <button type="button" onClick={() => onSendMessage('normal sohbet mesaji')}>
                Send Normal
            </button>
            <button
                type="button"
                onClick={() => onSendMessage(
                    'Bu belgeleri analiz et. Emsal karar ara; manuel daire filtresi kullanmadan semantik arama yap.',
                    [
                        new File(['pdf-a'], 'gerekceli-karar.pdf', { type: 'application/pdf' }),
                        new File(['pdf-b'], 'dilekce-taslak.pdf', { type: 'application/pdf' }),
                    ]
                )}
            >
                Send Files Legal
            </button>
            {messages.map((message, index) => (
                <div key={`${message.role}-${index}`}>{message.text}</div>
            ))}
        </div>
    ),
}));

vi.mock('../components/Toast', () => ({
    ToastContainer: () => null,
}));

vi.mock('../components/LoadingSpinner', () => ({
    LoadingSpinner: () => null,
}));

vi.mock('../components/Icon', () => ({
    SparklesIcon: () => null,
}));

vi.mock('../services/geminiService', () => ({
    analyzeDocuments: chatPageMocks.analyzeDocuments,
    generateSearchKeywords: vi.fn(),
    performWebSearch: chatPageMocks.performWebSearch,
    streamChatResponse: chatPageMocks.streamChatResponse,
    generatePetition: chatPageMocks.generatePetition,
}));

vi.mock('../src/hooks/useLegalSearch', () => ({
    useLegalSearch: () => ({
        search: chatPageMocks.searchLegalFromIntent,
        fetchFullText: vi.fn(),
        loading: false,
        analysis: null,
        decisions: [],
        error: null,
        fullTextCache: {},
    }),
}));

vi.mock('../src/utils/legalSearch', () => ({
    buildHybridSearchVariants: vi.fn((query: string) => [query]),
    inferUserRoleFromLegalSearchText: vi.fn(() => 'Sanık'),
    buildLegalSearchInputs: vi.fn((payload: any) => ({
        keyword: Array.isArray(payload.queryInput) ? payload.queryInput.join(' ') : String(payload.queryInput || ''),
        rawQuery: Array.isArray(payload.queryInput) ? payload.queryInput.join(' ') : String(payload.queryInput || ''),
        legalSearchPacket: payload.legalSearchPacket || null,
        userRole: payload.userRole,
    })),
    normalizeLegalSearchResults: vi.fn((payload: any) => payload || []),
    searchLegalDecisionsDetailed: chatPageMocks.searchLegalDecisionsDetailed,
    getLegalDocument: vi.fn(),
}));

vi.mock('../lib/supabase', () => ({
    supabase: {
        from: vi.fn(() => ({
            upsert: vi.fn(),
            insert: vi.fn(),
        })),
    },
}));

import ChatPage from '../src/pages/ChatPage';

describe('ChatPage legal intent parity', () => {
    beforeEach(() => {
        chatPageMocks.searchLegalFromIntent.mockReset();
        chatPageMocks.streamChatResponse.mockReset();
        chatPageMocks.analyzeDocuments.mockReset();
        chatPageMocks.performWebSearch.mockReset();
        chatPageMocks.generatePetition.mockReset();
        chatPageMocks.searchLegalDecisionsDetailed.mockReset();

        chatPageMocks.searchLegalFromIntent.mockResolvedValue([
            {
                title: 'Yargitay 3. Hukuk Dairesi Karari',
                daire: '3. Hukuk Dairesi',
                esasNo: '2024/10',
                kararNo: '2024/20',
                tarih: '01.01.2024',
                documentId: 'doc-1',
                documentUrl: 'https://example.com/karar/1',
            },
        ]);

        chatPageMocks.streamChatResponse.mockImplementation(async function* streamResponse() {
            yield { text: 'LLM cevabi' };
        });

        chatPageMocks.searchLegalDecisionsDetailed.mockResolvedValue({
            normalizedResults: [],
        });
    });

    it('uses the shared hook and short-circuits normal flow for explicit legal intent', async () => {
        render(
            <MemoryRouter>
                <ChatPage />
            </MemoryRouter>
        );

        fireEvent.click(screen.getByRole('button', { name: /send legal/i }));

        await waitFor(() => {
            expect(chatPageMocks.searchLegalFromIntent).toHaveBeenCalledWith(expect.objectContaining({
                text: 'emsal ara kira temerrut tahliye',
                skipAnalysis: true,
            }));
        });

        expect(chatPageMocks.streamChatResponse).not.toHaveBeenCalled();
        await waitFor(() => {
            expect(screen.getByText(/legal_research_batch/)).toBeInTheDocument();
            expect(screen.getByText(/Yargitay 3\. Hukuk Dairesi Karari/)).toBeInTheDocument();
        });
    }, 10000);

    it('renders the chat guide cards with Turkish copy', () => {
        render(
            <MemoryRouter>
                <ChatPage />
            </MemoryRouter>
        );

        expect(screen.getByText('Kısa Kullanım Rehberi')).toBeInTheDocument();
        expect(screen.getByText('Konuyu Kısa Anlatın')).toBeInTheDocument();
        expect(screen.getByText('Ne İstediğinizi Net Söyleyin')).toBeInTheDocument();
        expect(screen.getByText('Belge Yükleyebilirsiniz')).toBeInTheDocument();
        expect(screen.getByText('Dilekçe Öncesi Hazırlık İçin Uygun')).toBeInTheDocument();
    });

    it('shows an explicit no-result message instead of staying silent for legal intent', async () => {
        chatPageMocks.searchLegalFromIntent.mockResolvedValueOnce([]);

        render(
            <MemoryRouter>
                <ChatPage />
            </MemoryRouter>
        );

        fireEvent.click(screen.getByRole('button', { name: /send legal/i }));

        await waitFor(() => {
            expect(chatPageMocks.searchLegalFromIntent).toHaveBeenCalled();
        });

        expect(chatPageMocks.streamChatResponse).not.toHaveBeenCalled();
        await waitFor(() => {
            expect(screen.getByText(/Emsal karar aramasinda sonuc bulunamadi/)).toBeInTheDocument();
        });
    }, 10000);

    it('keeps the existing LLM flow when no legal intent is detected', async () => {
        render(
            <MemoryRouter>
                <ChatPage />
            </MemoryRouter>
        );

        fireEvent.click(screen.getByRole('button', { name: /send normal/i }));

        await waitFor(() => {
            expect(chatPageMocks.streamChatResponse).toHaveBeenCalled();
        });
        expect(chatPageMocks.searchLegalFromIntent).not.toHaveBeenCalled();
    });

    it('analyzes all uploaded files and still runs legal search for combined legal intent', async () => {
        chatPageMocks.analyzeDocuments.mockResolvedValue({
            summary: 'Volkan Polat dosya ozeti ve istinaf nedenleri. TCK 188/3 ile TCK 191 ayrimi, TCK 43/1 zincirleme suc, eksik inceleme ve ticaret kasti tartisilmalidir.',
            legalSearchPacket: null,
        });
        chatPageMocks.searchLegalDecisionsDetailed.mockResolvedValue({
            normalizedResults: [
                {
                    title: 'Ceza Genel Kurulu Karari',
                    daire: 'Ceza Genel Kurulu',
                    esasNo: '2012/294',
                    kararNo: '2012/253',
                    tarih: '26.06.2012',
                    documentId: 'doc-cgk',
                    documentUrl: 'https://example.com/cgk',
                },
            ],
        });

        render(
            <MemoryRouter>
                <ChatPage />
            </MemoryRouter>
        );

        fireEvent.click(screen.getByRole('button', { name: /send files legal/i }));

        await waitFor(() => {
            expect(chatPageMocks.analyzeDocuments).toHaveBeenCalled();
        });

        const uploadedFiles = chatPageMocks.analyzeDocuments.mock.calls[0][0];
        expect(uploadedFiles).toHaveLength(2);

        await waitFor(() => {
            expect(chatPageMocks.searchLegalDecisionsDetailed).toHaveBeenCalled();
        });
        expect(chatPageMocks.searchLegalDecisionsDetailed).toHaveBeenCalledWith(expect.objectContaining({
            rawQuery: expect.stringContaining('Volkan Polat dosya ozeti'),
            userRole: 'Sanık',
        }));
        expect(chatPageMocks.searchLegalDecisionsDetailed).toHaveBeenCalledWith(expect.objectContaining({
            rawQuery: expect.stringContaining('TCK 191'),
        }));
        expect(chatPageMocks.searchLegalDecisionsDetailed).toHaveBeenCalledWith(expect.objectContaining({
            rawQuery: expect.stringContaining('TCK 43/1'),
        }));
        expect(chatPageMocks.searchLegalFromIntent).not.toHaveBeenCalled();
        expect(chatPageMocks.streamChatResponse).toHaveBeenCalled();
        await waitFor(() => {
            expect(screen.getByText(/Ceza Genel Kurulu Karari/)).toBeInTheDocument();
        });
    }, 10000);
});
