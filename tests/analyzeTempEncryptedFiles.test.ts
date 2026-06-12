import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateContentStream = vi.fn();
const getGeminiClient = vi.fn(() => ({
    models: { generateContentStream },
}));

const decryptTemporaryFilesToInlineDataParts = vi.fn();
const cleanupTemporaryUploadRefs = vi.fn();
const getAuthenticatedUserFromRequest = vi.fn();
const normalizeTemporaryEncryptedFileRefs = vi.fn();

vi.mock('../backend/gemini/_shared.js', () => ({
    GEMINI_ANALYZE_FALLBACK_MODEL_NAME: '',
    GEMINI_ANALYZE_MODEL_NAME: 'gemini-2.5-flash',
    GEMINI_MODEL_NAME: 'gemini-test',
    GEMINI_STABLE_FALLBACK_MODEL_NAME: '',
    getGeminiClient,
}));

vi.mock('../backend/storage/temp-uploads.js', () => ({
    decryptTemporaryFilesToInlineDataParts,
    cleanupTemporaryUploadRefs,
    normalizeTemporaryEncryptedFileRefs,
}));

vi.mock('../lib/api/generationQuota.js', () => ({
    getAuthenticatedUserFromRequest,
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

describe('analyze handler temporary encrypted files', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        generateContentStream.mockReset();
        getGeminiClient.mockClear();
        decryptTemporaryFilesToInlineDataParts.mockReset();
        cleanupTemporaryUploadRefs.mockReset();
        getAuthenticatedUserFromRequest.mockReset();
        normalizeTemporaryEncryptedFileRefs.mockReset();
    });

    it('decrypts temporary files, sends inlineData to Gemini, and cleans up afterwards', async () => {
        const tempRefs = [{
            name: 'evidence.pdf',
            mimeType: 'application/pdf',
            size: 11,
            objectPath: 'tmp/user-1/job-1/file-1.enc',
            key: 'key',
            iv: 'iv',
        }];
        normalizeTemporaryEncryptedFileRefs.mockReturnValue(tempRefs);
        getAuthenticatedUserFromRequest.mockResolvedValue({ id: 'user-1' });
        decryptTemporaryFilesToInlineDataParts.mockResolvedValue([
            { inlineData: { mimeType: 'application/pdf', data: 'ZGVjcnlwdGVk' } },
        ]);
        generateContentStream.mockResolvedValue(streamText('{"summary":"ok"}'));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        const write = vi.fn();
        res.write = write;
        await handler({
            method: 'POST',
            headers: { authorization: 'Bearer token' },
            body: {
                uploadedFiles: [],
                temporaryEncryptedFiles: tempRefs,
                udfTextContent: '',
                wordTextContent: '',
            },
        } as any, res);

        expect(getAuthenticatedUserFromRequest).toHaveBeenCalledWith(expect.objectContaining({
            headers: { authorization: 'Bearer token' },
        }));
        expect(decryptTemporaryFilesToInlineDataParts).toHaveBeenCalledWith(tempRefs, { userId: 'user-1' });
        expect(generateContentStream).toHaveBeenCalledWith(expect.objectContaining({
            contents: [expect.objectContaining({
                parts: expect.arrayContaining([
                    { inlineData: { mimeType: 'application/pdf', data: 'ZGVjcnlwdGVk' } },
                ]),
            })],
        }));
        expect(cleanupTemporaryUploadRefs).toHaveBeenCalledWith(tempRefs);
        expect(write).toHaveBeenCalledWith(expect.stringContaining('"text":"{\\"summary\\":\\"ok\\"}"'));
        expect(write).toHaveBeenCalledWith(expect.stringContaining('"type":"done"'));
    });

    it('cleans up temporary files even when Gemini fails', async () => {
        const tempRefs = [{
            mimeType: 'application/pdf',
            size: 11,
            objectPath: 'tmp/user-1/job-1/file-1.enc',
            key: 'key',
            iv: 'iv',
        }];
        normalizeTemporaryEncryptedFileRefs.mockReturnValue(tempRefs);
        getAuthenticatedUserFromRequest.mockResolvedValue({ id: 'user-1' });
        decryptTemporaryFilesToInlineDataParts.mockResolvedValue([
            { inlineData: { mimeType: 'application/pdf', data: 'ZGVjcnlwdGVk' } },
        ]);
        generateContentStream.mockRejectedValue(new Error('model down'));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        res.write = vi.fn();
        await handler({
            method: 'POST',
            headers: { authorization: 'Bearer token' },
            body: {
                uploadedFiles: [],
                temporaryEncryptedFiles: tempRefs,
                udfTextContent: '',
                wordTextContent: '',
            },
        } as any, res);

        expect(res.write).toHaveBeenCalledWith(expect.stringContaining('model down'));
        expect(cleanupTemporaryUploadRefs).toHaveBeenCalledWith(tempRefs);
    });

    it('does not clean up temporary files before auth ownership is proven', async () => {
        const tempRefs = [{
            mimeType: 'application/pdf',
            size: 11,
            objectPath: 'tmp/user-2/job-1/file-1.enc',
            key: 'key',
            iv: 'iv',
        }];
        normalizeTemporaryEncryptedFileRefs.mockReturnValue(tempRefs);
        getAuthenticatedUserFromRequest.mockRejectedValue(Object.assign(new Error('invalid session'), { status: 401 }));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        await handler({
            method: 'POST',
            headers: { authorization: 'Bearer bad-token' },
            body: {
                uploadedFiles: [],
                temporaryEncryptedFiles: tempRefs,
                udfTextContent: '',
                wordTextContent: '',
            },
        } as any, res);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(cleanupTemporaryUploadRefs).not.toHaveBeenCalled();
    });

    it('returns a controlled timeout before Vercel can terminate long analysis calls', async () => {
        vi.useFakeTimers();
        vi.stubEnv('ANALYZE_GLOBAL_TIMEOUT_MS', '55000');
        normalizeTemporaryEncryptedFileRefs.mockReturnValue([]);
        getAuthenticatedUserFromRequest.mockResolvedValue({ id: 'user-1' });
        generateContentStream.mockImplementation(() => new Promise(() => undefined));

        const { default: handler } = await import('../backend/gemini/analyze.js');
        const res = createRes();
        const write = vi.fn();
        res.write = write;
        const handlerPromise = handler({
            method: 'POST',
            headers: { authorization: 'Bearer token' },
            body: {
                uploadedFiles: [],
                temporaryEncryptedFiles: [],
                udfTextContent: 'Uzun analiz metni',
                wordTextContent: '',
            },
        } as any, res);

        await vi.advanceTimersByTimeAsync(55_000);

        expect(write).toHaveBeenCalledWith(expect.stringContaining('"code":"ANALYZE_TIMEOUT"'));
        expect(res.end).toHaveBeenCalled();
        await expect(handlerPromise).resolves.toBe(res);
    });
});
