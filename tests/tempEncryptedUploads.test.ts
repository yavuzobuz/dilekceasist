import { describe, expect, it } from 'vitest';

import {
    DIRECT_ANALYZE_MAX_BYTES,
    MAX_TEMP_UPLOAD_FILE_BYTES,
    MAX_TEMP_UPLOAD_TOTAL_BYTES,
    __testables,
} from '../src/utils/tempEncryptedUploads';

const MB = 1024 * 1024;

describe('temp encrypted upload frontend helpers', () => {
    it('encrypts and decrypts a browser blob without storing the original filename', async () => {
        const source = new Blob(['secret petition bytes'], { type: 'application/pdf' });

        const encrypted = await __testables.encryptUploadSource({
            blob: source,
            name: 'very-sensitive-client-name.pdf',
            mimeType: 'application/pdf',
        });

        expect(encrypted.encryptedBlob.size).toBeGreaterThan(0);
        expect(encrypted.keyBase64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
        expect(encrypted.ivBase64).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);

        const roundTripped = await __testables.decryptForTest(
            encrypted.encryptedBlob,
            encrypted.keyBase64,
            encrypted.ivBase64
        );

        expect(new TextDecoder().decode(roundTripped)).toBe('secret petition bytes');
    });

    it('keeps small direct payloads inline and routes larger payloads through temp storage', () => {
        expect(__testables.shouldUseTemporaryUpload(DIRECT_ANALYZE_MAX_BYTES - 1)).toBe(false);
        expect(__testables.shouldUseTemporaryUpload(DIRECT_ANALYZE_MAX_BYTES + 1)).toBe(true);
    });

    it('rejects files over 50 MB and batches over 80 MB before upload', () => {
        expect(() => __testables.validateTemporaryUploadSources([
            { name: 'too-large.pdf', mimeType: 'application/pdf', size: MAX_TEMP_UPLOAD_FILE_BYTES + 1 },
        ])).toThrow(/50\.00 MB/);

        expect(() => __testables.validateTemporaryUploadSources([
            { name: 'one.pdf', mimeType: 'application/pdf', size: 41 * MB },
            { name: 'two.pdf', mimeType: 'application/pdf', size: 40 * MB },
        ])).toThrow(/80\.00 MB/);
    });

    it('rejects unsupported MIME types before encryption/upload', () => {
        expect(() => __testables.validateTemporaryUploadSources([
            { name: 'payload.exe', mimeType: 'application/x-msdownload', size: MB },
        ])).toThrow(/desteklenmeyen dosya turu/i);
    });

    it('exports the doubled analysis/chat size defaults', () => {
        expect(MAX_TEMP_UPLOAD_FILE_BYTES).toBe(50 * MB);
        expect(MAX_TEMP_UPLOAD_TOTAL_BYTES).toBe(80 * MB);
    });
});
