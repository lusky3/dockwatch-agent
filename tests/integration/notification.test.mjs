import { loadApp } from '../helpers/app.mjs';

const t = loadApp();
let fetchMock;
let linkId;

beforeAll(() => {
    linkId = Number(t.getDb().prepare('INSERT INTO notification_links (name, platform, platform_parameters, trigger_ids) VALUES (?, ?, ?, ?)')
        .run('n', 1, JSON.stringify({ apikey: 'k' }), '[]').lastInsertRowid);
});
beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('POST /api/notification/test', () => {
    it('sends the test notification and answers as upstream', async () => {
        const res = await t.post('/api/notification/test', { linkId, name: 'test' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ code: 200, response: { result: { code: 200, result: null } } });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('takes the dispatched form a primary uses', async () => {
        const res = await t.post('/api/?request=notification/test', { request: 'notification/test', linkId: String(linkId), name: 'health' });
        expect(res.body.response.result.code).toBe(200);
    });

    it('answers a failed delivery with its code and reason', async () => {
        fetchMock.mockImplementation(async () => new Response('{"details":{"response":"no"}}', { status: 401 }));
        const res = await t.post('/api/notification/test', { linkId, name: 'test' });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ code: 401, error: 'Test notification failed: Code 401, no' });
    });

    it('answers 500 when nothing was reached', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout'] });
        fetchMock.mockImplementation(async () => { throw new TypeError('fetch failed'); });
        const pending = t.post('/api/notification/test', { linkId, name: 'test' }).then((res) => res);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        await vi.advanceTimersByTimeAsync(5000);
        const res = await pending;
        vi.useRealTimers();
        expect(res.status).toBe(500);
        expect(res.body.error).toBe('Test notification failed: Code 0, TypeError');
    });

    it.each([{}, { linkId: 1 }, { name: 'test' }])('rejects %j', async (body) => {
        const res = await t.post('/api/notification/test', body);
        expect(res.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
