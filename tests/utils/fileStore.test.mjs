import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_CONFIG_DIR = path.join(__dirname, '..', '_test_config');

process.env.CONFIG_PATH = TEST_CONFIG_DIR;

// Force fresh import
const { readJsonFile, writeJsonFile, upgradeFiles, FILES } = await import('../../utils/fileStore.js');

function cleanup() {
    if (fs.existsSync(TEST_CONFIG_DIR)) {
        fs.rmSync(TEST_CONFIG_DIR, { recursive: true, force: true });
    }
}

describe('FileStore Utility', () => {
    beforeEach(() => { cleanup(); });
    afterAll(() => { cleanup(); });

    it('FILES contains expected names', () => {
        expect(FILES).toEqual(['health', 'commands', 'dependency', 'metrics', 'pull', 'sse', 'state', 'stats']);
    });

    it('readJsonFile returns [] for missing file', () => {
        expect(readJsonFile('dependency')).toEqual([]);
    });

    it('writeJsonFile and readJsonFile round-trip', () => {
        writeJsonFile('stats', { containers: 5 });
        const data = readJsonFile('stats');
        expect(data.containers).toBe(5);
    });

    it('writeJsonFile overwrites existing', () => {
        writeJsonFile('state', { v: 1 });
        writeJsonFile('state', { v: 2 });
        expect(readJsonFile('state').v).toBe(2);
    });

    it('rejects invalid file names', () => {
        expect(() => readJsonFile('evil')).toThrow('Invalid file name');
        expect(() => writeJsonFile('../../etc/passwd', {})).toThrow('Invalid file name');
    });

    it('rejects path traversal attempts', () => {
        expect(() => readJsonFile('../../../etc/passwd')).toThrow();
    });

    const at = (name) => path.join(TEST_CONFIG_DIR, name);
    const stored = (name) => JSON.parse(fs.readFileSync(at(name), 'utf8'));

    describe('the dependency file', () => {
        const put = (name, contents, age = 0) => {
            fs.mkdirSync(TEST_CONFIG_DIR, { recursive: true });
            fs.writeFileSync(at(name), JSON.stringify(contents));
            const time = Date.now() / 1000 - age;
            fs.utimesSync(at(name), time, time);
        };

        it("is stored under upstream's name", () => {
            writeJsonFile('dependency', { a: 1 });
            expect(fs.readdirSync(TEST_CONFIG_DIR)).toEqual(['dependencies.json']);
        });

        it('is taken over from the old name once', () => {
            put('dependency.json', { old: 1 });
            upgradeFiles();
            expect(readJsonFile('dependency')).toEqual({ old: 1 });
            // Still there for going back to 2.0
            expect(stored('dependency.json')).toEqual({ old: 1 });
            writeJsonFile('dependency', { new: 1 });
            upgradeFiles();
            expect(readJsonFile('dependency')).toEqual({ new: 1 });
        });

        it.each([[100, 0, 'theirs'], [0, 100, 'ours']])('is the newer one if both are there', (ours, theirs, expected) => {
            put('dependency.json', 'ours', ours);
            put('dependencies.json', 'theirs', theirs);
            upgradeFiles();
            expect(readJsonFile('dependency')).toBe(expected);
        });
    });

    describe('a write', () => {
        const failOn = (method, code) => vi.spyOn(fs, method).mockImplementation(() => { throw Object.assign(new Error(`${code}: failed`), { code }); });
        afterEach(() => { vi.restoreAllMocks(); });

        it.each(['writeFileSync', 'fsyncSync', 'renameSync'])('that fails leaves the file as it was (%s)', (method) => {
            writeJsonFile('commands', { a: 1 });
            failOn(method, 'ENOSPC');
            expect(() => writeJsonFile('commands', { b: 2 })).toThrow('ENOSPC');
            vi.restoreAllMocks();
            expect(stored('commands.json')).toEqual({ a: 1 });
            expect(fs.readdirSync(TEST_CONFIG_DIR)).toEqual(['commands.json']);
        });

        it('is complete on the disk before it takes the place of the file', () => {
            const steps = [];
            const { fsyncSync, renameSync } = fs;
            vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => { steps.push('sync'); return fsyncSync(fd); });
            vi.spyOn(fs, 'renameSync').mockImplementation((...args) => { steps.push('rename'); return renameSync(...args); });
            writeJsonFile('state', { a: 1 });
            expect(steps.slice(0, 2)).toEqual(['sync', 'rename']);
        });

        it('keeps the permissions, and a link', () => {
            writeJsonFile('state', { a: 1 });
            fs.chmodSync(at('state.json'), 0o600);
            fs.renameSync(at('state.json'), at('real.json'));
            fs.symlinkSync('real.json', at('state.json'));
            writeJsonFile('state', { a: 2 });
            expect(fs.lstatSync(at('state.json')).isSymbolicLink()).toBe(true);
            expect(stored('real.json')).toEqual({ a: 2 });
            expect(fs.statSync(at('real.json')).mode & 0o777).toBe(0o600);
        });

        it('keeps permissions the umask would take away', () => {
            writeJsonFile('state', { a: 1 });
            fs.chmodSync(at('state.json'), 0o666);
            // A worker cannot set the umask, so the open does what it would do
            const { openSync } = fs;
            vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => openSync(file, flags, mode === undefined ? mode : mode & ~0o077));
            writeJsonFile('state', { a: 2 });
            expect(fs.statSync(at('state.json')).mode & 0o777).toBe(0o666);
        });

        it.each([[0, 1], [1000, 0]])('keeps the owner if it may (uid %i)', (uid, times) => {
            writeJsonFile('state', { a: 1 });
            const { uid: owner, gid } = fs.statSync(at('state.json'));
            vi.spyOn(process, 'getuid').mockReturnValue(uid);
            const chown = vi.spyOn(fs, 'chownSync').mockImplementation(() => { throw new Error('EPERM'); });
            writeJsonFile('state', { a: 2 });
            expect(chown).toHaveBeenCalledTimes(times);
            if (times) expect(chown).toHaveBeenCalledWith(expect.any(String), owner, gid);
            expect(stored('state.json')).toEqual({ a: 2 });
        });

        it('goes through a link to a file that is not there yet', () => {
            fs.mkdirSync(at('real'), { recursive: true });
            fs.symlinkSync('real/state.json', at('state.json'));
            writeJsonFile('state', { a: 1 });
            expect(fs.lstatSync(at('state.json')).isSymbolicLink()).toBe(true);
            expect(stored('real/state.json')).toEqual({ a: 1 });
        });

        it('goes into the file if that is a mount, which nothing can replace', () => {
            writeJsonFile('state', { a: 1 });
            failOn('renameSync', 'EBUSY');
            writeJsonFile('state', { a: 2 });
            expect(stored('state.json')).toEqual({ a: 2 });
            expect(fs.readdirSync(TEST_CONFIG_DIR)).toEqual(['state.json']);
        });
    });

    describe('the upgrade at the start', () => {
        let warn;
        beforeEach(() => {
            warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            fs.mkdirSync(TEST_CONFIG_DIR, { recursive: true });
        });
        afterEach(() => { vi.restoreAllMocks(); });

        it('does not stop the start when it fails, and leaves the commands', () => {
            const text = JSON.stringify({ a: { servers: '1' } });
            fs.writeFileSync(at('commands.json'), text);
            fs.writeFileSync(at('dependency.json'), '{}');
            vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('disk is full'); });
            expect(() => upgradeFiles()).not.toThrow();
            expect(fs.readFileSync(at('commands.json'), 'utf8')).toBe(text);
            expect(warn.mock.calls.flat().join()).toMatch(/dependency.*disk is full.*commands.*disk is full/s);
        });

        it.each(['', '{"a": {"serv'])('warns of commands that cannot be read, and leaves them (%j)', (text) => {
            fs.writeFileSync(at('commands.json'), text);
            upgradeFiles();
            expect(warn.mock.calls.flat().join()).toMatch(/commands\.json.*No scheduled command/);
            expect(fs.readFileSync(at('commands.json'), 'utf8')).toBe(text);
        });

        it('says nothing when there is nothing to say', () => {
            upgradeFiles();
            fs.writeFileSync(at('commands.json'), '[]');
            upgradeFiles();
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe('commands', () => {
        const entry = (servers) => ({ command: 'docker/processList', servers, cron: '* * * * *' });

        it.each([['text', JSON.stringify], ['an object', (v) => v]])('posted as %s get their server as a number', (_, form) => {
            writeJsonFile('commands', form({ a: entry('1'), b: entry(2), c: entry('all') }));
            expect(stored('commands.json')).toEqual({ a: entry(1), b: entry(2), c: entry('all') });
        });

        it('are written as they came when there is nothing to change', () => {
            for (const text of ['{ "a": { "servers": 1 } }', 'not json', '[]', 'null']) {
                writeJsonFile('commands', text);
                expect(fs.readFileSync(at('commands.json'), 'utf8')).toBe(text);
            }
        });

        it('from an older version are corrected at the start', () => {
            fs.mkdirSync(TEST_CONFIG_DIR, { recursive: true });
            fs.writeFileSync(at('commands.json'), JSON.stringify({ a: entry('1') }));
            upgradeFiles();
            expect(stored('commands.json')).toEqual({ a: entry(1) });
        });
    });
});
