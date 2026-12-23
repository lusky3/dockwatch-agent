import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const cli = require('../../utils/dockerCli.js');
const { run, runJson, runStrict, assertRef, _setExec } = cli;

let calls;
function fake({ error = null, stdout = '', stderr = '' } = {}) {
    calls = [];
    _setExec((file, args, opts, cb) => {
        const call = { file, args, opts, input: '' };
        calls.push(call);
        cb(error, stdout, stderr);
        return { stdin: { on: () => {}, end: (d) => { call.input = d ?? ''; } } };
    });
}
const exit1 = Object.assign(new Error('exit 1'), { code: 1 });

afterEach(() => _setExec());

describe('utils/dockerCli', () => {
    it('returns stderr text on a non-zero exit instead of rejecting', async () => {
        fake({ error: exit1, stderr: 'Error: no such container: x\n' });
        expect(await run(['container', 'start', 'x'])).toBe('Error: no such container: x\n');
        expect(calls[0].file).toBe('docker');
        expect(calls[0].args).toEqual(['container', 'start', 'x']);
    });

    it('returns stdout then stderr, with a 15 s default timeout and a 64 MB buffer', async () => {
        fake({ stdout: 'out\n', stderr: 'warn\n' });
        expect(await run(['ps'])).toBe('out\nwarn\n');
        expect(calls[0].opts).toMatchObject({ timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
    });

    it('passes input on stdin and honours timeoutMs', async () => {
        fake();
        await run(['login'], { input: 'secret', timeoutMs: 1000 });
        expect(calls[0].input).toBe('secret');
        expect(calls[0].opts.timeout).toBe(1000);
    });

    it('says so when the command times out', async () => {
        fake({ error: Object.assign(new Error('killed'), { killed: true }) });
        expect(await run(['image', 'pull', 'x'])).toContain('timed out');
    });

    it('rejects when the docker binary cannot be run', async () => {
        fake({ error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) });
        await expect(run(['ps'])).rejects.toThrow('ENOENT');
    });

    it('turns JSON lines into an array string', async () => {
        fake({ stdout: '{"ID":"a"}\n{"ID":"b"}\n' });
        expect(JSON.parse(await runJson(['ps']))).toEqual([{ ID: 'a' }, { ID: 'b' }]);
        expect(calls[0].args).toEqual(['ps', '--format', '{{json .}}']);
    });

    it("returns '[]' for no output and ignores non-JSON lines", async () => {
        fake();
        expect(await runJson(['ps'])).toBe('[]');
        fake({ error: exit1, stdout: '\n[]\n', stderr: 'Error: No such object: x\n' });
        expect(await runJson(['inspect', 'x'])).toBe('[]');
    });

    it('runStrict rejects with the docker error on a non-zero exit', async () => {
        fake({ error: exit1, stderr: 'Cannot connect to the Docker daemon\n' });
        await expect(runStrict(['ps'])).rejects.toThrow('Cannot connect');
    });

    it('assertRef accepts names and refuses options and non-strings', () => {
        expect(assertRef('nginx:latest')).toBe('nginx:latest');
        for (const bad of ['--help', '-f', '', undefined, null, 5, ['a'], {}]) {
            expect(() => assertRef(bad)).toThrow(expect.objectContaining({ status: 400 }));
        }
    });
});
