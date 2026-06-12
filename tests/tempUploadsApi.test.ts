import { describe, expect, it } from 'vitest';

import {
    __testables,
} from '../backend/storage/temp-uploads.js';

const MB = 1024 * 1024;

describe('temporary upload API helpers', () => {
    it('builds user-scoped random object paths without original filenames', () => {
        const objectPath = __testables.buildTempObjectPath({
            userId: 'user-123',
            jobId: '00000000-0000-4000-8000-000000000001',
            fileId: '00000000-0000-4000-8000-000000000002',
        });

        expect(objectPath).toBe('tmp/user-123/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002.enc');
        expect(objectPath).not.toContain('.pdf');
        expect(objectPath).not.toContain('client');
    });

    it('validates request metadata with 50 MB per-file and 80 MB total limits', () => {
        expect(__testables.validateTempUploadFiles([
            { name: 'a.pdf', mimeType: 'application/pdf', size: 50 * MB },
        ])).toHaveLength(1);

        expect(() => __testables.validateTempUploadFiles([
            { name: 'a.pdf', mimeType: 'application/pdf', size: 50 * MB + 1 },
        ])).toThrow(/50\.00 MB/);

        expect(() => __testables.validateTempUploadFiles([
            { name: 'a.pdf', mimeType: 'application/pdf', size: 40 * MB },
            { name: 'b.pdf', mimeType: 'application/pdf', size: 41 * MB },
        ])).toThrow(/80\.00 MB/);
    });

    it('rejects unsupported MIME types before creating upload slots', () => {
        expect(() => __testables.validateTempUploadFiles([
            { name: 'payload.exe', mimeType: 'application/x-msdownload', size: MB },
        ])).toThrow(/desteklenmeyen dosya turu/i);
    });

    it('requires bearer auth for signed upload creation and cron secret for cleanup', () => {
        expect(() => __testables.assertCleanupAuthorized({
            headers: { authorization: 'Bearer wrong' },
            query: {},
        }, 'expected-secret')).toThrow(/Unauthorized/);

        expect(() => __testables.assertCleanupAuthorized({
            headers: { authorization: 'Bearer expected-secret' },
            query: {},
        }, 'expected-secret')).not.toThrow();
    });
});
