import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config();
dotenv.config({ path: '.env.local', override: false });

const firstNonEmptyEnv = (...values) =>
    values
        .map((value) => String(value || '').trim())
        .find(Boolean) || '';

const normalizePrivateKey = (value = '') => {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';

    const unquoted = (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
    )
        ? trimmed.slice(1, -1)
        : trimmed;

    return unquoted.replace(/\\n/g, '\n');
};

const GOOGLE_AUTH_SCOPES = ['https://www.googleapis.com/auth/cloud-platform'];

const createCredentialConfigError = (message) => {
    const error = new Error(message);
    error.status = 500;
    error.code = 'GEMINI_VERTEX_CREDENTIALS_INVALID';
    return error;
};

const validateCredentialFields = (envName, credentials) => {
    const credentialType = String(credentials?.type || '').trim();
    const requiredFields = credentialType === 'authorized_user'
        ? ['client_id', 'client_secret', 'refresh_token']
        : ['client_email', 'private_key'];
    const missingFields = requiredFields.filter((field) => !String(credentials?.[field] || '').trim());
    if (missingFields.length) {
        throw new Error(`${envName} is missing required field(s): ${missingFields.join(', ')}`);
    }
};

const parseJsonCredentialEnv = (envName, value = '') => {
    const raw = String(value || '').trim();
    if (!raw) return null;

    try {
        const parsed = JSON.parse(raw);
        if (parsed?.private_key) {
            parsed.private_key = normalizePrivateKey(parsed.private_key);
        }
        validateCredentialFields(envName, parsed);
        return { credentials: parsed };
    } catch (cause) {
        return {
            error: createCredentialConfigError(`${envName} must contain valid service account JSON: ${cause.message}`),
        };
    }
};

const parseBase64JsonCredentialEnv = (envName, value = '') => {
    const raw = String(value || '').trim();
    if (!raw) return null;

    try {
        return parseJsonCredentialEnv(envName, Buffer.from(raw, 'base64').toString('utf8'));
    } catch (cause) {
        return {
            error: createCredentialConfigError(`${envName} must contain base64-encoded service account JSON: ${cause.message}`),
        };
    }
};

const resolveGoogleAuthCredentialConfig = () => {
    const sources = [
        () => parseJsonCredentialEnv('GOOGLE_APPLICATION_CREDENTIALS_JSON', process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON),
        () => parseBase64JsonCredentialEnv('GOOGLE_APPLICATION_CREDENTIALS_BASE64', process.env.GOOGLE_APPLICATION_CREDENTIALS_BASE64),
        () => parseJsonCredentialEnv('GOOGLE_SERVICE_ACCOUNT_JSON', process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
        () => parseBase64JsonCredentialEnv('GOOGLE_SERVICE_ACCOUNT_JSON_BASE64', process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64),
    ];

    for (const source of sources) {
        const result = source();
        if (result) return result;
    }

    return { credentials: null, error: null };
};

export const GOOGLE_VERTEX_PROJECT_ID = firstNonEmptyEnv(
    process.env.GOOGLE_PROJECT_ID,
    process.env.GOOGLE_VERTEX_PROJECT_ID,
    process.env.GOOGLE_CLOUD_PROJECT,
    'project-c08e386b-c884-4d10-bc9'
);
export const GOOGLE_VERTEX_LOCATION = firstNonEmptyEnv(
    process.env.GOOGLE_LOCATION,
    process.env.GOOGLE_VERTEX_LOCATION,
    process.env.GOOGLE_CLOUD_LOCATION,
    'us-central1'
);
const GOOGLE_AUTH_CREDENTIAL_CONFIG = resolveGoogleAuthCredentialConfig();
export const GOOGLE_AUTH_CREDENTIALS = GOOGLE_AUTH_CREDENTIAL_CONFIG.credentials;
export const GOOGLE_AUTH_CREDENTIALS_ERROR = GOOGLE_AUTH_CREDENTIAL_CONFIG.error;
export const GEMINI_VERTEX_CONFIGURED = Boolean(GOOGLE_VERTEX_PROJECT_ID && GOOGLE_VERTEX_LOCATION);
export const GEMINI_EXPLICIT_CREDENTIALS_CONFIGURED = Boolean(GOOGLE_AUTH_CREDENTIALS);
const IS_VERCEL_RUNTIME = firstNonEmptyEnv(process.env.VERCEL, process.env.NOW_REGION) !== '';
export const GEMINI_VERTEX_CREDENTIALS_CONFIGURED = Boolean(
    GEMINI_VERTEX_CONFIGURED &&
    (!IS_VERCEL_RUNTIME || GEMINI_EXPLICIT_CREDENTIALS_CONFIGURED)
);
export const GEMINI_MODEL_NAME = process.env.GEMINI_MODEL_NAME || 'gemini-2.5-pro';
export const GEMINI_ANALYZE_MODEL_NAME =
    process.env.GEMINI_ANALYZE_MODEL_NAME ||
    process.env.VITE_GEMINI_ANALYZE_MODEL_NAME ||
    'gemini-2.5-flash';
export const GEMINI_ANALYZE_FALLBACK_MODEL_NAME =
    process.env.GEMINI_ANALYZE_FALLBACK_MODEL_NAME ||
    process.env.VITE_GEMINI_ANALYZE_FALLBACK_MODEL_NAME ||
    '';
export const GEMINI_PETITION_MODEL_NAME =
    process.env.GEMINI_PETITION_MODEL_NAME ||
    'gemini-2.5-pro';
export const GEMINI_STABLE_FALLBACK_MODEL_NAME =
    process.env.GEMINI_STABLE_FALLBACK_MODEL_NAME ||
    'gemini-2.5-pro';
export const GEMINI_LEGAL_SUMMARIZER_MODEL_NAME =
    process.env.GEMINI_LEGAL_SUMMARIZER_MODEL_NAME ||
    'gemini-2.5-pro';
export const GEMINI_FLASH_PREVIEW_MODEL_NAME =
    process.env.GEMINI_FLASH_PREVIEW_MODEL_NAME ||
    'gemini-2.5-pro';
export const GEMINI_CREDENTIALS_CONFIGURED = GEMINI_VERTEX_CREDENTIALS_CONFIGURED;

const buildVertexServiceAccountOptions = () => ({
    vertexai: true,
    project: GOOGLE_VERTEX_PROJECT_ID,
    location: GOOGLE_VERTEX_LOCATION,
    ...(GOOGLE_AUTH_CREDENTIALS ? {
        googleAuthOptions: {
            scopes: GOOGLE_AUTH_SCOPES,
            credentials: GOOGLE_AUTH_CREDENTIALS,
        },
    } : {}),
});

export const getGeminiClient = () => {
    if (!GEMINI_VERTEX_CONFIGURED) {
        const error = new Error('GOOGLE_PROJECT_ID and GOOGLE_LOCATION are required for Vertex AI');
        error.status = 500;
        throw error;
    }
    if (GOOGLE_AUTH_CREDENTIALS_ERROR) {
        throw GOOGLE_AUTH_CREDENTIALS_ERROR;
    }
    if (IS_VERCEL_RUNTIME && !GEMINI_EXPLICIT_CREDENTIALS_CONFIGURED) {
        const error = new Error('GOOGLE_APPLICATION_CREDENTIALS_JSON or GOOGLE_APPLICATION_CREDENTIALS_BASE64 is required for Vertex AI on Vercel');
        error.status = 500;
        error.code = 'GEMINI_VERTEX_CREDENTIALS_MISSING';
        throw error;
    }

    return new GoogleGenAI(buildVertexServiceAccountOptions());
};
