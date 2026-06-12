import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const createMockResponse = () => {
    const res = {
        statusCode: 200,
        payload: undefined as unknown,
        headers: new Map<string, string>(),
        setHeader: vi.fn((key: string, value: string) => {
            res.headers.set(key, value);
            return res;
        }),
        status: vi.fn((statusCode: number) => {
            res.statusCode = statusCode;
            return res;
        }),
        json: vi.fn((payload: unknown) => {
            res.payload = payload;
            return res;
        }),
        end: vi.fn(() => res),
    };

    return res;
};

describe('Gemini server boundary', () => {
    it('rejects unauthenticated Gemini requests before creating the Vertex client', async () => {
        vi.resetModules();

        const getGeminiClient = vi.fn();
        vi.doMock('../lib/api/cors.js', () => ({
            applyCors: vi.fn(() => true),
            getSafeErrorMessage: vi.fn((error: Error, fallback: string) => error?.message || fallback),
        }));
        vi.doMock('../lib/api/generationQuota.js', () => ({
            getAuthenticatedUserFromRequest: vi.fn(async () => {
                const error = new Error('Bearer token required') as Error & { status?: number };
                error.status = 401;
                throw error;
            }),
        }));
        vi.doMock('../backend/gemini/_shared.js', () => ({
            GEMINI_MODEL_NAME: 'gemini-2.5-pro',
            getGeminiClient,
        }));

        const { default: rewriteHandler } = await import('../backend/gemini/rewrite.js');
        const req = {
            method: 'POST',
            headers: {},
            body: { textToRewrite: 'Test metni' },
        };
        const res = createMockResponse();

        await rewriteHandler(req, res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith({ error: 'Bearer token required' });
        expect(getGeminiClient).not.toHaveBeenCalled();
    });

    it('keeps Gemini and Vertex configuration out of Vite public env names', async () => {
        const repoRoot = process.cwd();
        const checkedPaths = [
            'backend/gemini/_shared.js',
            'backend/gemini/document-analyzer.js',
            'backend/gemini/legal-search-plan-core.js',
            'backend/gemini/agentic-domain-signals.js',
            'backend/legal/karakazi-search.js',
            'lib/legal/simpleBedestenService.js',
            '.env.example',
            '.env.template',
        ];

        const contents = await Promise.all(
            checkedPaths.map(async (relativePath) => ({
                relativePath,
                text: await readFile(join(repoRoot, relativePath), 'utf8'),
            }))
        );

        const leakingFiles = contents
            .filter(({ text }) => text.includes('VITE_GEMINI'))
            .map(({ relativePath }) => relativePath);

        expect(leakingFiles).toEqual([]);
    });
});
