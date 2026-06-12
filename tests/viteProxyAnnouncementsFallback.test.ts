import { describe, expect, it } from 'vitest';

import { handleApiProxyError } from '../lib/devProxyFallback.js';

const createResponse = () => {
    return {
        headersSent: false,
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: '',
        writeHead(statusCode: number, headers: Record<string, string>) {
            this.statusCode = statusCode;
            this.headers = headers;
            this.headersSent = true;
        },
        end(body: string) {
            this.body = body;
        },
    };
};

describe('Vite API proxy fallback', () => {
    it('returns an empty announcement list when the optional public announcements API is unreachable', () => {
        const res = createResponse();

        handleApiProxyError(new Error('ECONNREFUSED'), { url: '/api/announcements?active=true' }, res);

        expect(res.statusCode).toBe(200);
        expect(res.headers['Content-Type']).toBe('application/json');
        expect(JSON.parse(res.body)).toEqual({ announcements: [] });
    });

    it('keeps backend unreachable failures visible for other API routes', () => {
        const res = createResponse();

        handleApiProxyError(new Error('ECONNREFUSED'), { url: '/api/gemini/chat' }, res);

        expect(res.statusCode).toBe(502);
        expect(JSON.parse(res.body).error).toContain('Backend API is unreachable');
    });
});
