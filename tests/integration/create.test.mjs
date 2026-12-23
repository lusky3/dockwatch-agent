import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
import { loadApp, lines } from '../helpers/app.mjs';

const t = loadApp();
const getDocker = createRequire(import.meta.url)('../../utils/docker.js');

const ID = 'f'.repeat(64);
const created = { id: ID, start: vi.fn() };
const existing = { stop: vi.fn(), remove: vi.fn(), start: vi.fn() };
const engine = { getContainer: vi.fn(() => existing), createContainer: vi.fn() };
getDocker._setInstance(engine);

const data = { Name: '/web', Config: { Image: 'nginx' }, HostConfig: { NetworkMode: 'bridge' }, NetworkSettings: { Networks: {} } };
const body = () => ({ inspect: JSON.stringify([data]) });

beforeEach(() => {
    t.reset();
    vi.clearAllMocks();
    engine.createContainer.mockResolvedValue(created);
});

describe('GET /api/dockerAPI/container/create', () => {
    it('returns a preview and touches nothing', async () => {
        t.docker(() => ({ stdout: lines(data) }));
        const res = await t.get('/api/dockerAPI/container/create?name=web');
        const preview = JSON.parse(res.body.response.result);
        expect(preview.endpoint).toBe('/containers/create?name=web');
        expect(preview.payload.Image).toBe('nginx');
        expect(t.args()).toEqual([['inspect', 'web', '--format', '{{json .}}']]);
        expect(engine.getContainer).not.toHaveBeenCalled();
        expect(engine.createContainer).not.toHaveBeenCalled();
        expect(existing.stop).not.toHaveBeenCalled();
        expect(existing.remove).not.toHaveBeenCalled();
    });

    it('400 without a usable name or when the container is unknown', async () => {
        expect((await t.get('/api/dockerAPI/container/create')).status).toBe(400);
        expect((await t.get('/api/dockerAPI/container/create?name=--help')).status).toBe(400);
        expect(t.calls).toHaveLength(0);
        t.docker(() => ({ code: 1, stderr: 'Error: No such object: nope\n' }));
        const res = await t.get('/api/dockerAPI/container/create?name=nope');
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('nope');
    });
});

describe('POST /api/docker/container/create', () => {
    it("creates from the primary's inspect string without starting it", async () => {
        const res = await t.post('/api/docker/container/create', body());
        expect(res.body.response.result.Id).toHaveLength(64);
        // Only the name may go in the URL: the body holds environment values
        expect(engine.createContainer).toHaveBeenCalledWith({ _query: { name: 'web' }, _body: expect.objectContaining({ Image: 'nginx' }) });
        expect(created.start).not.toHaveBeenCalled();
        expect(existing.stop).not.toHaveBeenCalled();
        expect(existing.remove).not.toHaveBeenCalled();
    });

    it("returns Docker's message when the create is refused", async () => {
        engine.createContainer.mockRejectedValue(Object.assign(new Error('(HTTP code 400) bad parameter - invalid mount config'),
            { json: { message: 'invalid mount config' } }));
        const res = await t.post('/api/docker/container/create', body());
        expect(res.status).toBe(200);
        expect(res.body.response.result.message).toBe('invalid mount config');
        expect(res.body.response.result.Id).toBeUndefined();
    });

    it('400 for a missing or unreadable inspect', async () => {
        for (const bad of [{}, { inspect: 'not json' }, { inspect: '[]' }, { inspect: '{"Name":"/x"}' }]) {
            expect((await t.post('/api/docker/container/create', bad)).status, JSON.stringify(bad)).toBe(400);
        }
        expect(engine.createContainer).not.toHaveBeenCalled();
    });
});
