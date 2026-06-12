import { createClient } from '@supabase/supabase-js';
import { randomUUID, webcrypto } from 'crypto';
import { applyCors, getSafeErrorMessage } from '../../lib/api/cors.js';

const MB = 1024 * 1024;
const DEFAULT_BUCKET = 'temp-uploads';
const DEFAULT_TTL_MINUTES = 60;
const DEFAULT_MAX_FILE_BYTES = 50 * MB;
const DEFAULT_MAX_TOTAL_BYTES = 80 * MB;
const ALLOWED_TEMP_UPLOAD_MIME_TYPES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/heic',
    'image/heif',
    'image/gif',
]);

const httpError = (status, message, code) => {
    const error = new Error(message);
    error.status = status;
    if (code) error.code = code;
    return error;
};

const parsePositiveInteger = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

export const getTempUploadConfig = () => ({
    bucket: process.env.TEMP_UPLOAD_BUCKET || DEFAULT_BUCKET,
    ttlMinutes: parsePositiveInteger(process.env.TEMP_UPLOAD_TTL_MINUTES, DEFAULT_TTL_MINUTES),
    maxFileBytes: parsePositiveInteger(process.env.TEMP_UPLOAD_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES),
    maxTotalBytes: parsePositiveInteger(process.env.TEMP_UPLOAD_MAX_TOTAL_BYTES, DEFAULT_MAX_TOTAL_BYTES),
});

const formatMb = (bytes) => (bytes / MB).toFixed(2);

const normalizeMimeType = (value = '') =>
    String(value || '')
        .split(';')[0]
        .trim()
        .toLowerCase();

const assertAllowedTempUploadMimeType = (mimeType, name = 'Belge') => {
    const normalized = normalizeMimeType(mimeType);
    if (!ALLOWED_TEMP_UPLOAD_MIME_TYPES.has(normalized)) {
        throw httpError(400, `${name} icin desteklenmeyen dosya turu.`, 'UNSUPPORTED_MIME_TYPE');
    }
    return normalized;
};

const getSupabaseConfig = () => {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !anonKey || !serviceRoleKey) {
        throw httpError(500, 'Supabase temp upload config missing.', 'SUPABASE_CONFIG_MISSING');
    }
    return { url, anonKey, serviceRoleKey };
};

const createAnonClient = () => {
    const { url, anonKey } = getSupabaseConfig();
    return createClient(url, anonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
    });
};

const createServiceRoleClient = () => {
    const { url, serviceRoleKey } = getSupabaseConfig();
    return createClient(url, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
    });
};

const getBearerToken = (authorizationHeader = '') => {
    if (typeof authorizationHeader !== 'string') return null;
    const [scheme, token] = authorizationHeader.split(' ');
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return null;
    return token.trim();
};

export const getAuthenticatedUserFromRequest = async (req) => {
    const token = getBearerToken(req?.headers?.authorization);
    if (!token) {
        throw httpError(401, 'Gecici belge yukleme icin giris yapmaniz gerekiyor.', 'AUTH_REQUIRED');
    }

    const supabaseAuth = createAnonClient();
    const { data: { user }, error } = await supabaseAuth.auth.getUser(token);
    if (error || !user) {
        throw httpError(401, 'Gecersiz oturum. Lutfen tekrar giris yapin.', 'INVALID_SESSION');
    }

    return user;
};

const sanitizeUuidish = (value) =>
    String(value || '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 80);

export const buildTempObjectPath = ({ userId, jobId = randomUUID(), fileId = randomUUID() }) => {
    const safeUserId = sanitizeUuidish(userId);
    const safeJobId = sanitizeUuidish(jobId);
    const safeFileId = sanitizeUuidish(fileId);
    if (!safeUserId || !safeJobId || !safeFileId) {
        throw httpError(400, 'Gecici belge yolu olusturulamadi.', 'INVALID_TEMP_PATH');
    }
    return `tmp/${safeUserId}/${safeJobId}/${safeFileId}.enc`;
};

export const validateTempUploadFiles = (files, config = getTempUploadConfig()) => {
    if (!Array.isArray(files) || files.length === 0) {
        throw httpError(400, 'Yuklenecek belge bilgisi gereklidir.', 'FILES_REQUIRED');
    }

    let totalBytes = 0;
    const normalized = files.map((file, index) => {
        const size = Number(file?.size || 0);
        const mimeType = String(file?.mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
        const name = String(file?.name || `Belge ${index + 1}`).trim() || `Belge ${index + 1}`;

        if (!Number.isFinite(size) || size <= 0) {
            throw httpError(400, `${name} icin gecersiz dosya boyutu.`, 'INVALID_FILE_SIZE');
        }
        if (size > config.maxFileBytes) {
            throw httpError(413, `${name} tek dosya limitini asiyor (${formatMb(size)} MB / ${formatMb(config.maxFileBytes)} MB).`, 'FILE_TOO_LARGE');
        }

        totalBytes += size;
        return { name, mimeType: assertAllowedTempUploadMimeType(mimeType, name), size };
    });

    if (totalBytes > config.maxTotalBytes) {
        throw httpError(413, `Toplam belge boyutu cok buyuk (${formatMb(totalBytes)} MB / ${formatMb(config.maxTotalBytes)} MB).`, 'TOTAL_TOO_LARGE');
    }

    return normalized;
};

export const normalizeTemporaryEncryptedFileRefs = (refs, config = getTempUploadConfig()) => {
    if (!Array.isArray(refs)) return [];

    let totalBytes = 0;
    return refs.map((ref, index) => {
        const objectPath = String(ref?.objectPath || '').trim();
        const key = String(ref?.key || '').trim();
        const iv = String(ref?.iv || '').trim();
        const mimeType = String(ref?.mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
        const size = Number(ref?.size || 0);
        const name = String(ref?.name || `Belge ${index + 1}`).trim() || `Belge ${index + 1}`;

        if (!objectPath.startsWith('tmp/') || objectPath.includes('..')) {
            throw httpError(400, 'Gecersiz gecici belge yolu.', 'INVALID_TEMP_PATH');
        }
        if (!key || !iv) {
            throw httpError(400, 'Sifreli gecici belge anahtar bilgisi eksik.', 'INVALID_ENCRYPTION_METADATA');
        }
        if (!Number.isFinite(size) || size <= 0) {
            throw httpError(400, `${name} icin gecersiz dosya boyutu.`, 'INVALID_FILE_SIZE');
        }
        if (size > config.maxFileBytes) {
            throw httpError(413, `${name} tek dosya limitini asiyor (${formatMb(size)} MB / ${formatMb(config.maxFileBytes)} MB).`, 'FILE_TOO_LARGE');
        }

        totalBytes += size;
        return {
            name,
            mimeType: assertAllowedTempUploadMimeType(mimeType, name),
            size,
            encryptedSize: Number(ref?.encryptedSize || 0) || undefined,
            objectPath,
            key,
            iv,
        };
    }).filter((ref) => {
        if (totalBytes > config.maxTotalBytes) {
            throw httpError(413, `Toplam belge boyutu cok buyuk (${formatMb(totalBytes)} MB / ${formatMb(config.maxTotalBytes)} MB).`, 'TOTAL_TOO_LARGE');
        }
        return ref;
    });
};

const assertUserOwnsTempRef = (ref, userId) => {
    const expectedPrefix = `tmp/${sanitizeUuidish(userId)}/`;
    if (!ref.objectPath.startsWith(expectedPrefix)) {
        throw httpError(403, 'Gecici belge bu kullaniciya ait degil.', 'TEMP_UPLOAD_FORBIDDEN');
    }
};

const base64ToUint8Array = (value) => new Uint8Array(Buffer.from(String(value || ''), 'base64'));

export const decryptTemporaryFilesToInlineDataParts = async (refs, { userId } = {}) => {
    const normalizedRefs = normalizeTemporaryEncryptedFileRefs(refs);
    if (normalizedRefs.length === 0) return [];

    const { bucket } = getTempUploadConfig();
    const supabase = createServiceRoleClient();
    const parts = [];

    for (const ref of normalizedRefs) {
        if (userId) {
            assertUserOwnsTempRef(ref, userId);
        }

        const { data, error } = await supabase.storage.from(bucket).download(ref.objectPath);
        if (error || !data) {
            throw httpError(500, 'Sifreli gecici belge indirilemedi.', 'TEMP_DOWNLOAD_FAILED');
        }

        const encryptedBytes = Buffer.from(await data.arrayBuffer());
        const cryptoKey = await webcrypto.subtle.importKey(
            'raw',
            base64ToUint8Array(ref.key),
            { name: 'AES-GCM' },
            false,
            ['decrypt']
        );
        const decryptedBytes = await webcrypto.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToUint8Array(ref.iv) },
            cryptoKey,
            encryptedBytes
        );

        parts.push({
            inlineData: {
                mimeType: ref.mimeType,
                data: Buffer.from(decryptedBytes).toString('base64'),
            },
        });
    }

    return parts;
};

export const cleanupTemporaryUploadRefs = async (refs) => {
    const paths = Array.from(new Set(
        (Array.isArray(refs) ? refs : [])
            .map((ref) => String(ref?.objectPath || '').trim())
            .filter((path) => path.startsWith('tmp/') && !path.includes('..'))
    ));
    if (paths.length === 0) return { removed: 0 };

    try {
        const { bucket } = getTempUploadConfig();
        const supabase = createServiceRoleClient();
        const { error } = await supabase.storage.from(bucket).remove(paths);
        if (error) {
            console.warn('Temporary upload cleanup failed:', error.message || error);
            return { removed: 0, error };
        }
        return { removed: paths.length };
    } catch (error) {
        console.warn('Temporary upload cleanup failed:', error?.message || error);
        return { removed: 0, error };
    }
};

export const assertCleanupAuthorized = (req, expectedSecret = process.env.CRON_SECRET) => {
    if (!expectedSecret) {
        throw httpError(500, 'CRON_SECRET tanimli degil.', 'CRON_SECRET_MISSING');
    }

    const token = getBearerToken(req?.headers?.authorization);
    if (token !== expectedSecret) {
        throw httpError(401, 'Unauthorized cleanup request.', 'UNAUTHORIZED_CLEANUP');
    }
};

const listExpiredObjectPaths = async (storage, bucket, prefix, cutoffMs, output = []) => {
    const { data, error } = await storage.from(bucket).list(prefix, {
        limit: 1000,
        sortBy: { column: 'created_at', order: 'asc' },
    });
    if (error) throw error;

    for (const item of data || []) {
        const path = prefix ? `${prefix}/${item.name}` : item.name;
        const itemDate = item.created_at || item.updated_at || item.last_accessed_at;
        const hasFileMetadata = Boolean(item.id || itemDate || item.metadata);

        if (!hasFileMetadata) {
            await listExpiredObjectPaths(storage, bucket, path, cutoffMs, output);
            continue;
        }

        const timestamp = itemDate ? new Date(itemDate).getTime() : 0;
        if (timestamp && timestamp < cutoffMs) {
            output.push(path);
        }
    }

    return output;
};

const cleanupExpiredTemporaryUploads = async () => {
    const config = getTempUploadConfig();
    const supabase = createServiceRoleClient();
    const cutoffMs = Date.now() - config.ttlMinutes * 60 * 1000;
    const paths = await listExpiredObjectPaths(supabase.storage, config.bucket, 'tmp', cutoffMs);
    if (paths.length === 0) return { removed: 0 };

    const { error } = await supabase.storage.from(config.bucket).remove(paths);
    if (error) throw error;
    return { removed: paths.length };
};

const handleCreateSignedUpload = async (req, res) => {
    const user = await getAuthenticatedUserFromRequest(req);
    const config = getTempUploadConfig();
    const files = validateTempUploadFiles(req.body?.files, config);
    const supabase = createServiceRoleClient();
    const jobId = randomUUID();

    const signedFiles = [];
    for (const file of files) {
        const objectPath = buildTempObjectPath({ userId: user.id, jobId });
        const { data, error } = await supabase.storage
            .from(config.bucket)
            .createSignedUploadUrl(objectPath);

        if (error || !data?.token) {
            throw httpError(500, 'Gecici belge icin imzali yukleme URL uretilmedi.', 'SIGNED_UPLOAD_FAILED');
        }

        signedFiles.push({
            name: file.name,
            mimeType: file.mimeType,
            size: file.size,
            objectPath,
            token: data.token,
            signedUrl: data.signedUrl,
        });
    }

    return res.status(200).json({
        bucket: config.bucket,
        jobId,
        expiresInSeconds: 60 * 60,
        files: signedFiles,
    });
};

const normalizeAction = (req) => {
    const raw = Array.isArray(req?.query?.action)
        ? req.query.action[0]
        : (req?.query?.action || req?.params?.action);
    return String(raw || '').trim().toLowerCase();
};

export default async function handler(req, res) {
    if (!applyCors(req, res, {
        methods: 'GET, POST, OPTIONS',
        headers: 'Content-Type, Authorization',
    })) {
        return res.status(403).json({ error: 'CORS: Origin not allowed' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const action = normalizeAction(req);

    try {
        if (action === 'create-signed-upload') {
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method not allowed' });
            }
            return await handleCreateSignedUpload(req, res);
        }

        if (action === 'cleanup') {
            if (req.method !== 'GET' && req.method !== 'POST') {
                return res.status(405).json({ error: 'Method not allowed' });
            }
            assertCleanupAuthorized(req);
            return res.status(200).json(await cleanupExpiredTemporaryUploads());
        }

        return res.status(404).json({ error: 'Temp upload endpoint not found' });
    } catch (error) {
        console.error('Temp upload API error:', error);
        return res.status(error?.status || 500).json({
            error: getSafeErrorMessage(error, 'Temp upload API error'),
            code: error?.code || 'TEMP_UPLOAD_ERROR',
        });
    }
}

export const __testables = {
    assertCleanupAuthorized,
    buildTempObjectPath,
    getTempUploadConfig,
    normalizeTemporaryEncryptedFileRefs,
    validateTempUploadFiles,
};
