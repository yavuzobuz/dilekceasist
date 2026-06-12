import { supabase } from '../../lib/supabase';
import type { TemporaryEncryptedFileRef, UploadedFile } from '../../types';
import { buildApiUrl } from './apiBaseUrl';

const MB = 1024 * 1024;
const DEFAULT_DIRECT_ANALYZE_MAX_BYTES = 2.5 * MB;
const DEFAULT_TEMP_UPLOAD_MAX_FILE_BYTES = 50 * MB;
const DEFAULT_TEMP_UPLOAD_MAX_TOTAL_BYTES = 80 * MB;
const ALLOWED_TEMP_UPLOAD_MIME_TYPES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/heic',
    'image/heif',
    'image/gif',
]);

const envNumber = (key: string, fallback: number): number => {
    const value = Number((import.meta as any)?.env?.[key]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

export const DIRECT_ANALYZE_MAX_BYTES = envNumber('VITE_DIRECT_ANALYZE_MAX_BYTES', DEFAULT_DIRECT_ANALYZE_MAX_BYTES);
export const MAX_TEMP_UPLOAD_FILE_BYTES = envNumber('VITE_TEMP_UPLOAD_MAX_FILE_BYTES', DEFAULT_TEMP_UPLOAD_MAX_FILE_BYTES);
export const MAX_TEMP_UPLOAD_TOTAL_BYTES = envNumber('VITE_TEMP_UPLOAD_MAX_TOTAL_BYTES', DEFAULT_TEMP_UPLOAD_MAX_TOTAL_BYTES);

export interface TemporaryUploadSource {
    blob: Blob;
    name?: string;
    mimeType: string;
    size?: number;
}

export interface BinaryAnalysisAccumulator {
    uploadedFiles: UploadedFile[];
    temporaryEncryptedFiles: TemporaryEncryptedFileRef[];
    totalBinaryBytes: number;
}

interface SignedUploadSlot {
    name?: string;
    mimeType: string;
    size: number;
    objectPath: string;
    token: string;
    signedUrl?: string;
}

interface EncryptedUploadSource {
    encryptedBlob: Blob;
    keyBase64: string;
    ivBase64: string;
}

const formatMb = (bytes: number): string => (bytes / MB).toFixed(2);

const normalizeMimeType = (value: string): string =>
    String(value || '')
        .split(';')[0]
        .trim()
        .toLowerCase();

const assertAllowedTempUploadMimeType = (mimeType: string, name = 'Belge'): string => {
    const normalized = normalizeMimeType(mimeType);
    if (!ALLOWED_TEMP_UPLOAD_MIME_TYPES.has(normalized)) {
        throw new Error(`${name} icin desteklenmeyen dosya turu.`);
    }
    return normalized;
};

const getSourceSize = (source: Pick<TemporaryUploadSource, 'blob' | 'size'>): number => {
    const size = Number(source.size ?? source.blob?.size ?? 0);
    return Number.isFinite(size) && size >= 0 ? size : 0;
};

const encodeBase64 = (value: ArrayBuffer | Uint8Array): string => {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    const nodeBuffer = (globalThis as any).Buffer;
    if (nodeBuffer) {
        return nodeBuffer.from(bytes).toString('base64');
    }

    let binary = '';
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.slice(index, index + chunkSize));
    }
    return btoa(binary);
};

const decodeBase64 = (value: string): Uint8Array => {
    const nodeBuffer = (globalThis as any).Buffer;
    if (nodeBuffer) {
        return new Uint8Array(nodeBuffer.from(value, 'base64'));
    }

    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
};

const readBlobAsBinary = (blob: Blob): Promise<ArrayBuffer | Uint8Array> => {
    const readNative = (blob as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer;
    if (typeof readNative === 'function') {
        return readNative.call(blob);
    }

    if (typeof FileReader !== 'undefined') {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(reader.error || new Error('Belge okunamadi.'));
            reader.onload = () => {
                if (reader.result instanceof ArrayBuffer) {
                    resolve(new Uint8Array(reader.result));
                    return;
                }
                reject(new Error('Belge ikili veri olarak okunamadi.'));
            };
            reader.readAsArrayBuffer(blob);
        });
    }

    return Promise.reject(new Error('Belge ikili veri olarak okunamadi.'));
};

export const blobToBase64 = async (blob: Blob): Promise<string> =>
    encodeBase64(await readBlobAsBinary(blob));

const buildAuthorizedJsonHeaders = async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.access_token) {
        headers.Authorization = `Bearer ${session.access_token}`;
    }
    return headers;
};

const readJsonResponse = async <T>(response: Response): Promise<T> => {
    const text = await response.text();
    const payload = text ? JSON.parse(text) : {};
    if (!response.ok) {
        throw new Error(payload?.error || payload?.details || `Temp upload API error (${response.status})`);
    }
    return payload as T;
};

const requestSignedUploadSlots = async (sources: TemporaryUploadSource[]): Promise<{ bucket: string; files: SignedUploadSlot[] }> => {
    const response = await fetch(buildApiUrl('/api/temp-uploads/create-signed-upload'), {
        method: 'POST',
        headers: await buildAuthorizedJsonHeaders(),
        body: JSON.stringify({
            files: sources.map((source) => ({
                name: source.name || '',
                mimeType: source.mimeType,
                size: getSourceSize(source),
            })),
        }),
    });

    return readJsonResponse(response);
};

export const validateTemporaryUploadSources = (
    sources: Array<Pick<TemporaryUploadSource, 'name' | 'mimeType' | 'size'>>
): void => {
    let totalBytes = 0;

    for (const source of sources) {
        const size = Number(source.size || 0);
        if (!Number.isFinite(size) || size <= 0) {
            throw new Error(`${source.name || 'Belge'} icin gecersiz dosya boyutu.`);
        }
        if (size > MAX_TEMP_UPLOAD_FILE_BYTES) {
            throw new Error(`${source.name || 'Belge'} tek dosya limitini asiyor (${formatMb(size)} MB / ${formatMb(MAX_TEMP_UPLOAD_FILE_BYTES)} MB).`);
        }
        assertAllowedTempUploadMimeType(source.mimeType, source.name || 'Belge');
        totalBytes += size;
    }

    if (totalBytes > MAX_TEMP_UPLOAD_TOTAL_BYTES) {
        throw new Error(`Analiz icin toplam belge boyutu cok buyuk (${formatMb(totalBytes)} MB / ${formatMb(MAX_TEMP_UPLOAD_TOTAL_BYTES)} MB).`);
    }
};

export const shouldUseTemporaryUpload = (sizeBytes: number): boolean =>
    Number(sizeBytes || 0) > DIRECT_ANALYZE_MAX_BYTES;

export const createBinaryAnalysisAccumulator = (): BinaryAnalysisAccumulator => ({
    uploadedFiles: [],
    temporaryEncryptedFiles: [],
    totalBinaryBytes: 0,
});

const encryptUploadSource = async (source: TemporaryUploadSource): Promise<EncryptedUploadSource> => {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = await readBlobAsBinary(source.blob);
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    const rawKey = await crypto.subtle.exportKey('raw', key);

    return {
        encryptedBlob: new Blob([encrypted], { type: 'application/octet-stream' }),
        keyBase64: encodeBase64(rawKey),
        ivBase64: encodeBase64(iv),
    };
};

const decryptForTest = async (encryptedBlob: Blob, keyBase64: string, ivBase64: string): Promise<ArrayBuffer> => {
    const key = await crypto.subtle.importKey(
        'raw',
        decodeBase64(keyBase64),
        { name: 'AES-GCM' },
        false,
        ['decrypt']
    );
    return crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: decodeBase64(ivBase64) },
        key,
        await readBlobAsBinary(encryptedBlob)
    );
};

export const uploadTemporaryEncryptedFiles = async (sources: TemporaryUploadSource[]): Promise<TemporaryEncryptedFileRef[]> => {
    const normalizedSources = sources.map((source) => ({
        ...source,
        mimeType: assertAllowedTempUploadMimeType(source.mimeType || 'application/octet-stream', source.name || 'Belge'),
        size: getSourceSize(source),
    }));

    validateTemporaryUploadSources(normalizedSources);

    const slotsResponse = await requestSignedUploadSlots(normalizedSources);
    const bucket = slotsResponse.bucket || 'temp-uploads';
    const slots = Array.isArray(slotsResponse.files) ? slotsResponse.files : [];

    if (slots.length !== normalizedSources.length) {
        throw new Error('Temp upload icin beklenen imzali yukleme bilgisi alinamadi.');
    }

    const refs: TemporaryEncryptedFileRef[] = [];
    for (let index = 0; index < normalizedSources.length; index += 1) {
        const source = normalizedSources[index];
        const slot = slots[index];
        if (!slot?.objectPath || !slot?.token) {
            throw new Error('Temp upload imzali yukleme bilgisi eksik.');
        }

        const encrypted = await encryptUploadSource(source);
        const { error } = await supabase.storage
            .from(bucket)
            .uploadToSignedUrl(slot.objectPath, slot.token, encrypted.encryptedBlob, {
                contentType: 'application/octet-stream',
                upsert: false,
            });

        if (error) {
            throw new Error(error.message || 'Sifreli gecici belge yuklenemedi.');
        }

        refs.push({
            name: source.name,
            mimeType: source.mimeType,
            size: source.size,
            encryptedSize: encrypted.encryptedBlob.size,
            objectPath: slot.objectPath,
            key: encrypted.keyBase64,
            iv: encrypted.ivBase64,
        });
    }

    return refs;
};

export const addBinaryFileForAnalysis = async (
    accumulator: BinaryAnalysisAccumulator,
    source: TemporaryUploadSource
): Promise<void> => {
    const size = getSourceSize(source);
    const nextTotal = accumulator.totalBinaryBytes + size;
    validateTemporaryUploadSources([{ name: source.name, mimeType: source.mimeType, size }]);
    if (nextTotal > MAX_TEMP_UPLOAD_TOTAL_BYTES) {
        throw new Error(`Analiz icin toplam belge boyutu cok buyuk (${formatMb(nextTotal)} MB / ${formatMb(MAX_TEMP_UPLOAD_TOTAL_BYTES)} MB).`);
    }

    if (shouldUseTemporaryUpload(size)) {
        const refs = await uploadTemporaryEncryptedFiles([{ ...source, size }]);
        accumulator.temporaryEncryptedFiles.push(...refs);
    } else {
        accumulator.uploadedFiles.push({
            name: source.name,
            mimeType: source.mimeType,
            data: await blobToBase64(source.blob),
        });
    }

    accumulator.totalBinaryBytes = nextTotal;
};

export const __testables = {
    decryptForTest,
    encryptUploadSource,
    shouldUseTemporaryUpload,
    validateTemporaryUploadSources,
};
