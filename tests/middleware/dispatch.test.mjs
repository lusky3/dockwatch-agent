import { describe, it, expect, beforeEach } from 'vitest';
import supertest from 'supertest';
import { loadApp } from '../helpers/app.mjs';

const t = loadApp();
const big = { contents: 'x'.repeat(2 * 1024 * 1024) };
// Each test uses its own app-level limiter budget: only failures count
const noKey = (url) => supertest(t.app).get(url).set('X-Api-Key', 'wrong');

beforeEach(() => t.reset());

describe('?request= dispatch', () => {
    it.each(['request', 'endpoint'])('routes /api/?%s=', async (key) => {
        const res = await t.get(`/api/?${key}=server/ping`);
        expect(res.status).toBe(200);
        expect(res.body.response.result).toMatch(/^v2\./);
    });

    it('lets endpoint override request, as upstream does', async () => {
        const res = await t.get('/api/?request=server/nope&endpoint=server/ping');
        expect(res.status).toBe(200);
    });

    it('keeps the other parameters and ignores request in the body', async () => {
        const res = await t.post('/api/?request=docker/container/stop', { name: 'x', request: 'docker/container/stop' });
        expect(res.status).toBe(200);
        expect(t.actions()).toEqual([['container', 'stop', 'x']]);
        const link = await t.post('/api/?request=database/notification/link/add&platformId=1',
            { triggerIds: [1], platformParameters: {}, senderName: 's' });
        expect(link.status).toBe(200);
    });

    it.each(['../ping', 'http://x/y', 'docker', '', 'server/ping?x=1', 'a/b/c/d/e/f'])('400 for request=%j', async (name) => {
        expect((await t.get(`/api/?request=${encodeURIComponent(name)}`)).status).toBe(400);
    });

    it('400 for a repeated request parameter and 405 for an unknown one', async () => {
        expect((await t.get('/api/?request=server/ping&request=server/time')).status).toBe(400);
        expect((await t.get('/api/?request=nope/nope')).status).toBe(405);
        expect((await t.get('/api/')).status).toBe(405);
    });
});

describe('limits', () => {
    it('accepts a body of a few megabytes', async () => {
        expect((await t.post('/api/?request=file/state', big)).status).toBe(200);
    });

    it('answers unreadable and oversized bodies as JSON', async () => {
        const bad = await supertest(t.app).post('/api/file/state').set({ 'X-Api-Key': 'dockwatch', 'Content-Type': 'application/json' }).send('{nope');
        expect(bad.status).toBe(400);
        expect(bad.body).toEqual({ code: 400, error: expect.any(String) });
        const huge = await t.post('/api/file/state', { contents: 'x'.repeat(26 * 1024 * 1024) });
        expect(huge.status).toBe(413);
        expect(huge.body.code).toBe(413);
    });

    it('checks the key before reading the body', async () => {
        const res = await supertest(t.app).post('/api/file/state').set('X-Api-Key', 'wrong').send(big);
        expect(res.status).toBe(401);
    });

    it('does not count authenticated requests against the rate limit', async () => {
        for (let i = 0; i < 150; i++) {
            expect((await t.get('/api/server/ping')).status).toBe(200);
        }
    });

    it('stops repeated bad keys', async () => {
        const statuses = [];
        for (let i = 0; i < 101; i++) statuses.push((await noKey('/api/server/ping')).status);
        expect(statuses.at(-1)).toBe(429);
        expect(statuses).toContain(401);
    });
});
