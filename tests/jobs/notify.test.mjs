import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { notify, notifyLink } = require('../../utils/notify');
const { buildTelegramMessage, buildMattermostMessage, filterPayload } = require('../../utils/notify/messages');
const { runJob, JOBS } = require('../../utils/schedule.js');

const NOTIFIARR = 1;
const TELEGRAM = 2;
const MATTERMOST = 3;
const SECRETS = { apikey: 'key-SECRET-1', botToken: '123:SECRET-2', url: 'https://mm.invalid/hooks/SECRET-3' };

const db = () => t.getDb();
const triggerIdOf = (name) => db().prepare('SELECT id FROM notification_triggers WHERE name = ?').get(name).id;

function addLink(platform, triggers, parameters) {
    const raw = typeof parameters === 'string' ? parameters : JSON.stringify(parameters ?? {
        [NOTIFIARR]: { apikey: SECRETS.apikey },
        [TELEGRAM]: { botToken: SECRETS.botToken, chatId: '-100' },
        [MATTERMOST]: { url: SECRETS.url, username: ' bot ' },
    }[platform]);
    return Number(db().prepare('INSERT INTO notification_links (name, platform, platform_parameters, trigger_ids) VALUES (?, ?, ?, ?)')
        .run('l', platform, raw, JSON.stringify(triggers.map((name) => String(triggerIdOf(name))))).lastInsertRowid);
}

const respond = (status, body = {}) => new Response(JSON.stringify(body), { status });
let fetchMock;
let output;

const HEALTH = { event: 'health', container: 'web', restarted: 1 };

const logged = () => {
    const dir = path.join(t.dir, 'logs');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.log')) : [];
    return [
        ...files.map((f) => fs.readFileSync(path.join(dir, String(f)), 'utf8')),
        ...output.flatMap((spy) => spy.mock.calls.map((args) => args.join(' '))),
    ].join('\n');
};

const expectNoSecrets = (text) => {
    for (const secret of ['SECRET-1', 'SECRET-2', 'SECRET-3']) expect(text).not.toContain(secret);
};

beforeEach(() => {
    db().prepare('DELETE FROM notification_links').run();
    db().prepare("UPDATE settings SET value = 'node-a' WHERE key = 'serverName'").run();
    fs.rmSync(path.join(t.dir, 'logs'), { recursive: true, force: true });
    fetchMock = vi.fn(async () => respond(200));
    vi.stubGlobal('fetch', fetchMock);
    output = ['log', 'error', 'warn'].map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
});
afterEach(() => {
    JOBS.length = 0;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    for (const spy of output) spy.mockRestore();
});

const request = (call = 0) => {
    const [url, options] = fetchMock.mock.calls[call];
    return { url, ...options, body: JSON.parse(options.body) };
};

describe('notify', () => {
    it('sends to every link subscribed to the trigger, and no other', async () => {
        const a = addLink(NOTIFIARR, ['health']);
        const b = addLink(MATTERMOST, ['added', 'health']);
        addLink(TELEGRAM, ['added']);
        expect(await notify('health', HEALTH)).toEqual([{ linkId: a, code: 200 }, { linkId: b, code: 200 }]);
        expect(fetchMock.mock.calls.map(([url]) => url).sort())
            .toEqual(['https://mm.invalid/hooks/SECRET-3', 'https://notifiarr.com/api/v1/notification/dockwatch']);
    });

    it('posts to Notifiarr with the key in a header, filtered and with the server name', async () => {
        addLink(NOTIFIARR, ['health']);
        const payload = { ...HEALTH, restarted: 0, extra: 'no' };
        await notify('health', payload);
        const sent = request();
        expect(sent.method).toBe('POST');
        expect(sent.headers['x-api-key']).toBe(SECRETS.apikey);
        expect(sent.headers['content-type']).toBe('application/json');
        expect(sent.signal).toBeInstanceOf(AbortSignal);
        expect(sent.redirect).toBe('manual');
        expect(sent.body).toEqual({ event: 'health', container: 'web', server: { name: 'node-a' } });
        expect(payload).toEqual({ ...HEALTH, restarted: 0, extra: 'no' });
    });

    it('leaves the server out without a server name', async () => {
        db().prepare("UPDATE settings SET value = '' WHERE key = 'serverName'").run();
        addLink(NOTIFIARR, ['health']);
        await notify('health', HEALTH);
        expect(request().body).toEqual(HEALTH);
    });

    it('posts to Telegram and Mattermost as upstream does', async () => {
        addLink(TELEGRAM, ['added']);
        await notify('added', { event: 'state', added: [{ container: 'web' }] });
        expect(request().url).toBe('https://api.telegram.org/bot123:SECRET-2/sendMessage');
        expect(request().body).toEqual({
            chat_id: '-100',
            text: 'Dockwatch: Container state change\nServer: \\_node\\-a\\_\n\n*Added*:\n\\- web\n\n',
            parse_mode: 'MarkdownV2',
            disable_web_page_preview: true,
        });
        db().prepare('DELETE FROM notification_links').run();
        addLink(MATTERMOST, ['added']);
        await notify('added', { event: 'state', added: [{ container: 'web' }] });
        expect(request(1).body).toEqual({
            text: '##### Dockwatch: Container state change\nServer: _node-a_\n\n| Type | Container |\n| ----- | ----- |\n| Added | web |\n',
            username: 'bot',
        });
    });

    it.each(['not json SECRET-1', 'null', '"SECRET-1"'])('delivers the other links when one has parameters %j', async (raw) => {
        const broken = addLink(NOTIFIARR, ['health'], raw);
        const good = addLink(MATTERMOST, ['health']);
        expect(await notify('health', HEALTH)).toEqual([{ linkId: broken, code: 400 }, { linkId: good, code: 200 }]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(logged()).toContain(`link ${broken}`);
        expectNoSecrets(logged());
    });

    it.each([
        [NOTIFIARR, {}], [TELEGRAM, { chatId: '1' }], [TELEGRAM, { botToken: 'x' }], [MATTERMOST, {}], [9, {}],
    ])('does not send for platform %i with parameters %j', async (platform, parameters) => {
        const id = addLink(platform, ['health'], parameters);
        expect(await notify('health', HEALTH)).toEqual([{ linkId: id, code: 400 }]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('retries a 500 exactly once, five seconds later', async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation(async () => respond(500));
        const id = addLink(NOTIFIARR, ['health']);
        const done = notify('health', HEALTH);
        await vi.advanceTimersByTimeAsync(4999);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await done).toEqual([{ linkId: id, code: 500 }]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([200, 201, 400, 401])('does not retry a %i', async (status) => {
        fetchMock.mockImplementation(async () => respond(status));
        const id = addLink(NOTIFIARR, ['health']);
        expect(await notify('health', HEALTH)).toEqual([{ linkId: id, code: status === 201 ? 200 : status }]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('logs no credential, even when fetch or the reply repeats it', async () => {
        vi.useFakeTimers();
        addLink(NOTIFIARR, ['health']);
        addLink(TELEGRAM, ['health']);
        addLink(MATTERMOST, ['health']);
        fetchMock.mockImplementation(async (url, options) => {
            const echo = `${url} ${options.headers['x-api-key'] ?? ''}`;
            if (url.includes('mm.invalid')) throw new TypeError(`Failed to parse URL from ${url}`, { cause: new Error(echo) });
            return respond(500, { description: echo, details: { response: echo } });
        });
        const done = notify('health', HEALTH);
        await vi.advanceTimersByTimeAsync(5000);
        expect((await done).map((r) => r.code)).toEqual([500, 500, 0]);
        expect(logged()).toContain('500');
        expectNoSecrets(logged());
    });

    it('logs each platform to its own notification log', async () => {
        const id = addLink(NOTIFIARR, ['health']);
        await notify('health', HEALTH);
        const log = fs.readFileSync(path.join(t.dir, 'logs', 'notifications', 'Notifiarr.log'), 'utf8');
        expect(log).toContain(`link ${id}: health sent, code 200`);
    });

    it('does nothing for an unknown trigger and never throws', async () => {
        addLink(NOTIFIARR, ['health']);
        expect(await notify('nope', HEALTH)).toEqual([]);
        expect(await notify(undefined, null)).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('notifyLink', () => {
    it('sends the test payload of the trigger to that link alone, marked as a test', async () => {
        const id = addLink(MATTERMOST, []);
        addLink(MATTERMOST, ['updates']);
        expect(await notifyLink(id, 'updates')).toEqual({ code: 200, result: '' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(request().body.text).toBe('##### Dockwatch: Updates\nServer: _node-a_\n\n| Type | Container |\n| ----- | ----- |\n| Available | Dockwatch |\n`[TEST NOTIFICATION]`');
    });

    it.each(['updated', 'updates', 'stateChange', 'added', 'removed', 'prune', 'cpuHigh', 'memHigh', 'health', 'test', 'security', 'backup', 'intrusion'])(
        'has a test payload for %s', async (name) => {
            const id = addLink(NOTIFIARR, []);
            expect(await notifyLink(id, name)).toEqual({ code: 200, result: '' });
            expect(request().body.event).toEqual(expect.any(String));
        });

    it('reports the code and the reason of a failure', async () => {
        fetchMock.mockImplementation(async () => respond(401, { details: { response: `bad key ${SECRETS.apikey}` } }));
        const id = addLink(NOTIFIARR, []);
        expect(await notifyLink(id, 'test')).toEqual({ code: 401, result: 'Code 401, bad key ***' });
    });

    it('fails for an unknown link or trigger', async () => {
        const id = addLink(NOTIFIARR, []);
        expect((await notifyLink(999, 'test')).code).toBe(400);
        expect((await notifyLink(id, 'toString')).code).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('message text', () => {
    const server = { name: 'node-a' };
    const pre = { version: '1.0', digest: 'a' };
    const post = { version: '1.1', digest: 'b' };
    const table = (title, column, ...rows) => [`##### Dockwatch: ${title}`, 'Server: _node-a_', '', `| Type | ${column} |`, '| ----- | ----- |', ...rows, ''].join('\n');
    const escaped = String.raw`Server: \_node\-a\_`;
    const lines = (...parts) => parts.join('\n');

    // trigger, payload, Telegram text, Mattermost text: as upstream's builders
    const fixtures = [
        ['updated', { event: 'updates', updated: [{ container: 'web', pre, post }] },
            lines('Dockwatch: Updates', escaped, '', '*Updated*:', String.raw`\- web \[1\.0 → 1\.1\]`, '', ''),
            table('Updates', 'Container', '| Updated | web [1.0 → 1.1] |')],
        ['updates', { event: 'updates', available: [{ container: 'my_app' }, { container: 'db' }] },
            lines('Dockwatch: Updates', escaped, '', '*Available*:', String.raw`\- my\_app`, String.raw`\- db`, '', ''),
            table('Updates', 'Container', '| Available | my_app, db |')],
        // Upstream's Mattermost builder lists changes only when there are none
        ['stateChange', { event: 'state', changes: [{ container: 'web', previous: 'running', current: 'exited' }] },
            lines('Dockwatch: Container state change', escaped, '', '*Changed*:', String.raw`\- web \[running → exited\]`, '', ''),
            ''],
        ['added', { event: 'state', added: [{ container: 'web' }] },
            lines('Dockwatch: Container state change', escaped, '', '*Added*:', String.raw`\- web`, '', ''),
            table('Container state change', 'Container', '| Added | web |')],
        ['removed', { event: 'state', removed: [{ container: 'web' }] },
            lines('Dockwatch: Container state change', escaped, '', '*Removed*:', String.raw`\- web`, '', ''),
            table('Container state change', 'Container', '| Removed | web |')],
        // Upstream's Mattermost builder never adds a volume or image name
        ['prune', { event: 'prune', network: ['a_default'], volume: ['0123456789abcdefghijklmnop'], image: ['9ae98bd7cfec'] },
            lines('Dockwatch: Pruned', escaped, '', '*Networks:*', String.raw`\- a\\_default`, '',
                '*Volumes:*', String.raw`\- 0123456\.\.\.\.\.jklmnop`, '', '*Images:*', String.raw`\- 9ae98bd7cfec`, '', ''),
            table('Pruned', 'Pruned', '| Networks | a_default |', '| Volumes |  |', '| Images |  |')],
        ['cpuHigh', { event: 'usage', cpu: [{ container: 'web', usage: '12.34' }], cpuThreshold: '10' },
            lines('Dockwatch: High usage', escaped, '', String.raw`*CPU* \(\>\= 10%\):`, String.raw`\- web → 12\.34%`, '', ''),
            lines('##### :warning: Dockwatch: High usage', 'Server: _node-a_', '', '*CPU* (>= 10%):', '- web → 12.34%', '', '')],
        ['memHigh', { event: 'usage', mem: [{ container: 'web', usage: 81.5 }], memThreshold: '80' },
            lines('Dockwatch: High usage', escaped, '', String.raw`*Memory* \(\>\= 80%\):`, String.raw`\- web → 81\.5%`, '', ''),
            lines('##### :warning: Dockwatch: High usage', 'Server: _node-a_', '', '*Memory* (>= 80%):', '- web → 81.5%', '', '')],
        ['health', { event: 'health', container: 'web', restarted: 1 },
            lines('Dockwatch: Health', escaped, '', '*web* → Restarted at 3:05 PM', '', ''),
            lines('##### Dockwatch: Health', 'Server: _node-a_', '', '*web* → Restarted at 3:05 PM', '', '')],
        // Upstream's Telegram builder has no security case
        ['security', { event: 'security', containers: 2, critical: 1, high: 0 },
            '',
            lines('##### Dockwatch: Security', 'Server: _node-a_', 'Containers: 2', '', '*Vulnerabilities*:',
                '- Critical: 1', '- High: ', '- Medium: ', '- Low: ', '- Unknown: ', '', '')],
        ['intrusion', { event: 'intrusion', type: 'invalid_login', ip: '192.0.2.1', method: 'POST', uri: '/x', username: 'a' },
            lines('Dockwatch: Intrusion', escaped, String.raw`Type: invalid\_login`, String.raw`IP: 192\.0\.2\.1`, 'Method: POST', 'URI: /x', 'Username: a', '', ''),
            lines('##### :warning: Dockwatch: Intrusion', 'Server: _node-a_', 'Type: invalid_login', 'IP: 192.0.2.1', 'Method: POST', 'URI: /x', 'Username: a', '', '')],
        ['backup', { event: 'backup', type: 'manual', status: 'success', runtime: '4s', size: '1.2 MiB' },
            lines('Dockwatch: Backup', escaped, 'Type: manual', 'Status: success', 'Runtime: 4s', String.raw`Size: 1\.2 MiB`, '', ''),
            lines('##### Dockwatch: Backup', 'Server: _node-a_', 'Type: manual', 'Status: success', 'Runtime: 4s', 'Size: 1.2 MiB', '', '')],
        ['test', { event: 'test', title: 'x', message: 'Hello.' },
            lines('Dockwatch: Test', '', String.raw`Hello\.`, '', ''),
            lines('##### Dockwatch: Test', '', 'Hello.', '', '')],
    ];

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 0, 5, 15, 5));
    });

    it.each(fixtures)('matches upstream for %s', (trigger, payload, telegram, mattermost) => {
        const filtered = { ...filterPayload(trigger, payload), server };
        expect(buildTelegramMessage(filtered)).toBe(telegram);
        expect(buildMattermostMessage(filtered)).toBe(mattermost);
    });

    it('lists pruned images with their size on Telegram and, as upstream, nothing on Mattermost', () => {
        const payload = { event: 'prune', imageList: [{ cr: 'a/b:1', size: '400000' }, { cr: 'c', size: 0 }], server };
        expect(buildTelegramMessage(payload)).toBe(lines('Dockwatch: Pruned', escaped, '', '*Image List:*',
            String.raw`\- a/b:1 \(390\.63 KiB\)`, String.raw`\- c \(0\)`, '', ''));
        expect(buildMattermostMessage(payload)).toBe('');
    });

    it('drops the values PHP calls empty', () => {
        expect(filterPayload('prune', { event: 'prune', network: [], volume: '0', image: null, imageList: false, other: 1 })).toEqual({ event: 'prune' });
    });
});

describe('jobs', () => {
    const job = (result) => ({ name: 'a', due: () => true, disabledKey: null, run: async () => result });
    const health = { notifications: [{ trigger: 'health', payload: HEALTH }] };

    it('sends what a job returns', async () => {
        addLink(NOTIFIARR, ['health', 'added']);
        JOBS.push(job({ notifications: [...health.notifications, { trigger: 'added', payload: { event: 'state', added: [{ container: 'web' }] } }] }));
        expect(await runJob('a')).toBe('ran');
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        expect(request(1).body.added).toEqual([{ container: 'web' }]);
    });

    it('neither waits for delivery nor keeps the job running', async () => {
        fetchMock.mockImplementation(() => new Promise(() => {}));
        addLink(NOTIFIARR, ['health']);
        JOBS.push(job(health));
        expect(await runJob('a')).toBe('ran');
        expect(await runJob('a')).toBe('ran');
    });

    it.each([{ notifications: 5 }, { notifications: [null] }])('is not failed by %j', async (result) => {
        JOBS.push(job(result));
        expect(await runJob('a')).toBe('ran');
    });
});
