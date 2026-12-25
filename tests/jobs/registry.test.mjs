import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const registry = require('../../utils/registry.js');

const DIGEST = `sha256:${'a'.repeat(64)}`;
const ok = (stdout) => ({ stdout });
const fail = (stderr, code = 1) => ({ error: Object.assign(new Error(`Command failed: regctl\n${stderr}`), { code }), stderr });

/** Answers each call with the next reply; the last one repeats. */
function fake(...replies) {
    const calls = [];
    registry._setExec((file, args, opts, callback) => {
        calls.push([file, args]);
        const { error = null, stdout = '', stderr = '' } = replies[Math.min(calls.length, replies.length) - 1];
        callback(error, stdout, stderr);
    });
    return calls;
}

/** Let the pause before a retry pass. */
async function settle(promise) {
    const settled = promise.then((value) => ({ value }), (error) => ({ error }));
    await vi.runAllTimersAsync();
    const { value, error } = await settled;
    if (error) throw error;
    return value;
}

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-03-11T12:00:00Z') }));
afterEach(() => {
    vi.useRealTimers();
    registry._setExec();
});

describe('digest', () => {
    it('asks for the digest of the manifest list', async () => {
        const calls = fake(ok(`${DIGEST}\n`));
        expect(await registry.digest('nginx:1')).toBe(DIGEST);
        expect(calls).toEqual([['regctl', ['image', 'digest', '--list', 'nginx:1']]]);
    });

    it('retries once after an empty answer, three seconds later', async () => {
        const calls = fake(ok(''), ok(`${DIGEST}\n`));
        const answer = registry.digest('nginx');
        await vi.advanceTimersByTimeAsync(2999);
        expect(calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await answer).toBe(DIGEST);
        expect(calls).toHaveLength(2);
    });

    it('rejects a second empty answer', async () => {
        const calls = fake(ok('\n'));
        await expect(settle(registry.digest('nginx'))).rejects.toThrow('empty answer');
        expect(calls).toHaveLength(2);
    });

    it('accepts a sha512 digest', async () => {
        const sha512 = `sha512:${'b'.repeat(128)}`;
        fake(ok(`${sha512}\n`));
        expect(await registry.digest('nginx')).toBe(sha512);
    });

    it.each([
        ['a warning line first', `WARN secret-text\n${DIGEST}`],
        ['a second line', `${DIGEST}\nsecret-text`],
        ['other text', 'secret-text'],
        ['a short digest', 'sha256:abc'],
        ['a long digest', `${DIGEST}a`],
        ['a sha512 of the wrong length', `sha512:${'a'.repeat(64)}`],
    ])('rejects %s, without quoting it', async (_, stdout) => {
        fake(ok(stdout));
        const error = await settle(registry.digest('nginx')).then(() => null, (e) => e);
        expect(error.message).toBe('regctl digest failed: not a digest');
    });

    it.each([
        ['request failed: unauthorized [http 401]', 'login rejected or access denied'],
        ['request failed: forbidden [http 403]', 'login rejected or access denied'],
        ['request failed: not found [http 404]', 'image not found'],
        ['request failed: too many requests [http 429]', 'rate limited'],
        ['dial tcp: lookup registry: no such host', 'registry unreachable'],
        ['something unforeseen', 'exit 1'],
    ])('rejects "%s" as %s, without repeating regctl', async (stderr, reason) => {
        fake(fail(`${stderr}\nAuthorization: Basic c2VjcmV0\nhttps://user:hunter2@host/v2/?token=abc`));
        const error = await settle(registry.digest('nginx')).then(() => null, (e) => e);
        expect(error.message).toContain(reason);
        expect(error.message).not.toMatch(/Authorization|c2VjcmV0|hunter2|token=/);
        expect(error.cause).toBeUndefined();
    });

    it('rejects on exit 1 even with output', async () => {
        fake({ ...fail('boom'), stdout: DIGEST });
        await expect(settle(registry.digest('nginx'))).rejects.toThrow('exit 1');
    });

    it('reports a timeout and a missing binary', async () => {
        fake({ error: Object.assign(new Error('killed'), { killed: true }) });
        await expect(settle(registry.digest('nginx'))).rejects.toThrow('timed out');
        const calls = fake({ error: Object.assign(new Error('spawn regctl ENOENT'), { code: 'ENOENT' }) });
        await expect(settle(registry.digest('nginx'))).rejects.toThrow('could not be run');
        expect(calls).toHaveLength(1);
    });

    it('refuses a ref that would be read as an option', async () => {
        const calls = fake(ok(DIGEST));
        await expect(registry.digest('--help')).rejects.toThrow('Invalid');
        await expect(registry.ageDays('--help', DIGEST)).rejects.toThrow('Invalid');
        await expect(registry.ageDays('nginx', '')).rejects.toThrow('Invalid');
        expect(calls).toHaveLength(0);
    });
});

describe('ageDays', () => {
    const config = (created) => ok(JSON.stringify({ architecture: 'amd64', created }));

    it.each([
        ['nginx', 'nginx'],
        ['nginx:1.2', 'nginx'],
        ['host:5000/a/b:1', 'host:5000/a/b'],
        ['host:5000/a/b', 'host:5000/a/b'],
        [`ghcr.io/a/b:1@${DIGEST}`, 'ghcr.io/a/b'],
    ])('reads the config of %s from %s', async (image, repo) => {
        const calls = fake(config('2026-03-01T12:00:00.123456789Z'));
        await registry.ageDays(image, DIGEST);
        expect(calls).toEqual([['regctl', ['image', 'config', `${repo}@${DIGEST}`]]]);
    });

    it('counts whole days since the image was created', async () => {
        fake(config('2026-03-01T13:00:00.123456789Z'));
        expect(await registry.ageDays('nginx', DIGEST)).toBe(9);
    });

    it('counts an image dated in the future as new', async () => {
        fake(config('2026-04-11T12:00:00Z'));
        expect(await registry.ageDays('nginx', DIGEST)).toBe(0);
    });

    it('retries once after an empty answer', async () => {
        const calls = fake(ok(''), config('2026-03-10T12:00:00Z'));
        expect(await settle(registry.ageDays('nginx', DIGEST))).toBe(1);
        expect(calls).toHaveLength(2);
    });

    it.each([['not json'], ['{}'], ['null'], ['{"created":"soon"}']])('rejects the config %s', async (stdout) => {
        fake(ok(stdout));
        await expect(registry.ageDays('nginx', DIGEST)).rejects.toThrow('no creation date');
    });
});
