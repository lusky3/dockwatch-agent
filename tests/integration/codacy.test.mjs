import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { loadApp } from '../helpers/app.mjs';

const t = loadApp();
const require = createRequire(import.meta.url);
const redact = require('../../utils/redactUrl.js');

describe('container logs', () => {
    // The primary inserts this result into its page as HTML
    it('escapes markup written by the container', async () => {
        t.docker(() => ({ stdout: '2026-01-01T00:00:01.000000000Z <img src=x onerror=alert(1)> a&amp;b\n' }));
        const res = await t.get('/api/docker/container/logs?name=web');
        expect(res.body.response.result).toBe('&lt;img src=x onerror=alert(1)&gt; a&amp;amp;b<br>');
    });
});

describe('access log redaction', () => {
    it('stays fast on a URL full of separators, which needs no key to send', () => {
        const url = `/${'?'.repeat(100_000)}`;
        const started = performance.now();
        expect(redact(url)).toBe(url);
        expect(performance.now() - started).toBeLessThan(500);
    });

    it('still masks values after a doubled or repeated separator', () => {
        expect(redact('/api/??apikey=a&&password=b&x&name=web')).toBe('/api/??apikey=***&&password=***&x&name=web');
        expect(redact('/api/?apikey=a=b?c')).toBe('/api/?apikey=***');
    });
});
