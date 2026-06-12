import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateContent = vi.fn();
const generateContentStream = vi.fn();

vi.mock('../backend/gemini/_shared.js', () => ({
    GEMINI_ANALYZE_FALLBACK_MODEL_NAME: '',
    GEMINI_ANALYZE_MODEL_NAME: 'gemini-2.5-flash',
    GEMINI_MODEL_NAME: 'gemini-test',
    GEMINI_STABLE_FALLBACK_MODEL_NAME: 'gemini-2.5-pro',
    getGeminiClient: vi.fn(() => ({
        models: { generateContent, generateContentStream },
    })),
}));

vi.mock('../backend/storage/temp-uploads.js', () => ({
    cleanupTemporaryUploadRefs: vi.fn(),
    decryptTemporaryFilesToInlineDataParts: vi.fn(async () => []),
    normalizeTemporaryEncryptedFileRefs: vi.fn(() => []),
}));

vi.mock('../lib/api/generationQuota.js', () => ({
    getAuthenticatedUserFromRequest: vi.fn(async () => ({ id: 'test-user' })),
}));

const createRes = () => {
    const res: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        setHeader: vi.fn((key: string, value: string) => {
            res.headers[key] = value;
        }),
        status: vi.fn((code: number) => {
            res.statusCode = code;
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

async function* streamText(text: string) {
    yield {
        candidates: [{
            content: {
                parts: [{ text }],
            },
        }],
    };
}

describe('analyze handler timeout guard', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        generateContent.mockReset();
        generateContentStream.mockReset();
    });

    it('returns a controlled timeout before Vercel can terminate long analysis calls', async () => {
        vi.useFakeTimers();
        vi.stubEnv('ANALYZE_GLOBAL_TIMEOUT_MS', '55000');
        generateContentStream.mockImplementation(() => new Promise(() => undefined));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        const write = vi.fn();
        res.write = write;
        const handlerPromise = handler({
            method: 'POST',
            headers: {},
            body: {
                uploadedFiles: [],
                udfTextContent: 'Uzun analiz metni',
                wordTextContent: '',
            },
        } as any, res);

        await vi.advanceTimersByTimeAsync(55_000);

        expect(write).toHaveBeenCalledWith(expect.stringContaining('"code":"ANALYZE_TIMEOUT"'));
        expect(res.end).toHaveBeenCalled();
        await expect(handlerPromise).resolves.toBe(res);
    });

    it('keeps the streaming analysis connection alive while waiting for the model on Render', async () => {
        vi.useFakeTimers();
        vi.stubEnv('RENDER', 'true');
        vi.stubEnv('ANALYZE_GLOBAL_TIMEOUT_MS', '300000');
        generateContentStream.mockImplementation(() => new Promise(() => undefined));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        const write = vi.fn();
        res.write = write;

        const handlerPromise = handler({
            method: 'POST',
            headers: {},
            body: {
                uploadedFiles: [],
                udfTextContent: 'Uzun analiz metni',
                wordTextContent: '',
            },
        } as any, res);

        await vi.advanceTimersByTimeAsync(30_000);

        expect(write).toHaveBeenCalledWith(expect.stringContaining('"type":"heartbeat"'));
        await vi.advanceTimersByTimeAsync(270_000);
        await expect(handlerPromise).resolves.toBe(res);
    });

    it('uses the dedicated fast analyze model for document analysis', async () => {
        generateContentStream.mockResolvedValueOnce(streamText('{"summary":"ok"}'));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        const write = vi.fn();
        res.write = write;

        await handler({
            method: 'POST',
            headers: {},
            body: {
                uploadedFiles: [{
                    name: 'test.pdf',
                    mimeType: 'application/pdf',
                    data: 'JVBERi0xLjQ=',
                }],
                udfTextContent: '',
                wordTextContent: '',
            },
        } as any, res);

        expect(generateContentStream).toHaveBeenCalledWith(expect.objectContaining({
            model: 'gemini-2.5-flash',
        }));
        expect(write).toHaveBeenCalledWith(expect.stringContaining('"text":"{\\"summary\\":\\"ok\\"}"'));
        expect(write).toHaveBeenCalledWith(expect.stringContaining('"type":"done"'));
    });

    it('does not fall back to the slower stable model for uploaded-file analysis', async () => {
        const unavailableError: any = new Error('model unavailable');
        unavailableError.status = 503;
        generateContentStream.mockRejectedValue(unavailableError);

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();

        await handler({
            method: 'POST',
            headers: {},
            body: {
                uploadedFiles: [{
                    name: 'scan.pdf',
                    mimeType: 'application/pdf',
                    data: 'JVBERi0xLjQ=',
                }],
                udfTextContent: '',
                wordTextContent: '',
            },
        } as any, res);

        const models = generateContentStream.mock.calls.map(([options]) => options.model);
        expect(models).toEqual([
            'gemini-2.5-flash',
            'gemini-2.5-flash',
        ]);
        expect(models).not.toContain('gemini-2.5-pro');
    });
});
