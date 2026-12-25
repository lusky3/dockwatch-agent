import { describe, it, expect, beforeEach, afterAll } from 'vitest';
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
            expect(readJsonFile('dependency')).toEqual({ old: 1 });
            expect(fs.readdirSync(TEST_CONFIG_DIR)).toEqual(['dependencies.json']);
        });

        it.each([[100, 0, 'theirs'], [0, 100, 'ours']])('is the newer one if both are there', (ours, theirs, expected) => {
            put('dependency.json', 'ours', ours);
            put('dependencies.json', 'theirs', theirs);
            expect(readJsonFile('dependency')).toBe(expected);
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
