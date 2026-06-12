import { describe, expect, it } from 'vitest';

import {
    getRateLimitDelayMs,
    parseRetryAfterMs,
} from '../lib/legal/requestThrottle.js';

describe('requestThrottle', () => {
    it('parses Retry-After seconds and HTTP dates', () => {
        const now = Date.parse('2026-05-11T10:00:00.000Z');

        expect(parseRetryAfterMs('3', now)).toBe(3000);
        expect(parseRetryAfterMs('Mon, 11 May 2026 10:00:05 GMT', now)).toBe(5000);
        expect(parseRetryAfterMs('bad-value', now)).toBe(0);
    });

    it('uses Retry-After metadata before exponential jitter', () => {
        const headers = new Headers({ 'Retry-After': '4' });

        expect(getRateLimitDelayMs({ status: 429, headers }, 0)).toBe(4000);
        expect(getRateLimitDelayMs({ status: 429, retryAfterMs: 6000 }, 0)).toBe(6000);
    });
});
