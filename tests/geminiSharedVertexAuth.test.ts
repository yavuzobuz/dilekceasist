import { beforeEach, describe, expect, it, vi } from 'vitest';

const importSharedWithMockedGenAI = async () => {
    const GoogleGenAI = vi.fn(function GoogleGenAIMock(this: { options?: unknown }, options: unknown) {
        this.options = options;
    });

    vi.doMock('@google/genai', () => ({
        GoogleGenAI,
    }));

    const shared = await import('../backend/gemini/_shared.js');
    return { ...shared, GoogleGenAI };
};

describe('backend gemini shared client auth', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.unstubAllEnvs();
    });

    it('creates a Vertex AI client that uses ADC by default', async () => {
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        vi.stubEnv('GOOGLE_PRIVATE_KEY', '');
        vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS_JSON', '');
        vi.stubEnv('GOOGLE_PROJECT_ID', 'project-c08e386b-c884-4d10-bc9');
        vi.stubEnv('GOOGLE_LOCATION', 'us-central1');

        const { getGeminiClient, GoogleGenAI } = await importSharedWithMockedGenAI();

        getGeminiClient();

        expect(GoogleGenAI).toHaveBeenCalledWith({
            vertexai: true,
            project: 'project-c08e386b-c884-4d10-bc9',
            location: 'us-central1',
        });
    });

    it('uses JSON credentials from env for Vercel where ADC is unavailable', async () => {
        vi.stubEnv('GEMINI_API_KEY', 'legacy-api-key-that-must-not-be-used');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        vi.stubEnv('GOOGLE_PROJECT_ID', 'project-c08e386b-c884-4d10-bc9');
        vi.stubEnv('GOOGLE_LOCATION', 'us-central1');
        vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS_JSON', JSON.stringify({
            type: 'service_account',
            project_id: 'project-c08e386b-c884-4d10-bc9',
            client_email: 'vertex-sa@example.iam.gserviceaccount.com',
            private_key: '-----BEGIN PRIVATE KEY-----\\nabc123\\n-----END PRIVATE KEY-----\\n',
        }));

        const { getGeminiClient, GoogleGenAI } = await importSharedWithMockedGenAI();

        getGeminiClient();

        expect(GoogleGenAI).toHaveBeenCalledWith({
            vertexai: true,
            project: 'project-c08e386b-c884-4d10-bc9',
            location: 'us-central1',
            googleAuthOptions: {
                scopes: ['https://www.googleapis.com/auth/cloud-platform'],
                credentials: {
                    type: 'service_account',
                    project_id: 'project-c08e386b-c884-4d10-bc9',
                    client_email: 'vertex-sa@example.iam.gserviceaccount.com',
                    private_key: '-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\n',
                },
            },
        });
    });

    it('does not fall back to API key auth', async () => {
        vi.stubEnv('GEMINI_API_KEY', 'legacy-api-key');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        vi.stubEnv('GOOGLE_PRIVATE_KEY', '');
        vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS_JSON', '');
        vi.stubEnv('GOOGLE_PROJECT_ID', 'project-c08e386b-c884-4d10-bc9');
        vi.stubEnv('GOOGLE_LOCATION', 'us-central1');

        const { getGeminiClient, GoogleGenAI } = await importSharedWithMockedGenAI();

        getGeminiClient();

        expect(GoogleGenAI).toHaveBeenCalledWith({
            vertexai: true,
            project: 'project-c08e386b-c884-4d10-bc9',
            location: 'us-central1',
        });
    });

    it('fails closed when a provided service account env var cannot be parsed', async () => {
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        vi.stubEnv('GOOGLE_PROJECT_ID', 'project-c08e386b-c884-4d10-bc9');
        vi.stubEnv('GOOGLE_LOCATION', 'us-central1');
        vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS_JSON', '{not-json');
        vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS_BASE64', '');

        const { getGeminiClient, GoogleGenAI } = await importSharedWithMockedGenAI();

        expect(() => getGeminiClient()).toThrow(/GOOGLE_APPLICATION_CREDENTIALS_JSON/);
        expect(GoogleGenAI).not.toHaveBeenCalled();
    });
});
