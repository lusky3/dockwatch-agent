// How the database gets to where a full Dockwatch imports it from, and in what form.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const V1 = require('../../utils/migrations/001_initial_schema.js');
const V2 = require('../../utils/migrations/002_upstream_schema.js');

let dir;
let getDb;
let warn;
const legacy = () => path.join(dir, 'dockwatch.db');
const target = () => path.join(dir, 'database', 'dockwatch.db');
const files = () => fs.readdirSync(path.join(dir, 'database')).sort();
const rows = (db, table) => db.prepare(`SELECT * FROM ${table}`).all();
const settingsOf = (db) => Object.fromEntries(rows(db, 'settings').map((r) => [r.name, r.value]));
const warnings = () => warn.mock.calls.flat().join('\n');

const REPO = path.dirname(require.resolve('../../package.json'));

/** @param {string} [root]  where the program is, if not here */
function open(dbPath, root = REPO) {
    getDb?._close();
    process.env.CONFIG_PATH = dir;
    if (dbPath) process.env.DB_PATH = dbPath;
    else delete process.env.DB_PATH;
    for (const name of ['database', 'databaseFile', 'fileStore']) delete require.cache[path.join(root, 'utils', `${name}.js`)];
    getDb = require(path.join(root, 'utils', 'database.js'));
    return getDb();
}

/** A database as dockwatch-agent 2.0.0 left it. Returned open, so its data is still in the -wal file. */
function writeV2(file, sql = '') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec("CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT DEFAULT (datetime('now')))");
    for (const step of [V1, V2]) {
        step.up(db);
        db.prepare('INSERT INTO migrations (name) VALUES (?)').run(step.name);
    }
    db.exec(`
        INSERT INTO containers (id, hash, updates, frequency, minAge, containerGui) VALUES (3, '${md5('web')}', 1, '30 4 * * 1', 5, 'http://gui'),
            (7, '${md5('db')}', 0, '', 0, NULL);
        INSERT INTO groups_ (id, hash, name) VALUES (2, '${md5('media')}', 'media');
        INSERT INTO group_container_links (group_id, container_id) VALUES (2, 7);
        INSERT INTO notification_links (id, name, platform, platform_parameters, trigger_ids) VALUES (4, 'chat', 3, '{"url":"http://x"}', '[1,12]');
        INSERT INTO servers (id, name, url, apikey) VALUES (5, 'other', 'http://o', 'k');
        UPDATE settings SET value = '20 1 * * *' WHERE key = 'updatesFrequency';
        ${sql}`);
    return db;
}

/** A database as upstream left it at `migration`, before it moved to MySQL. */
function writeUpstream(file, migration = '022') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    const late = migration >= '017';
    db.exec(`
        CREATE TABLE settings (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, value TEXT NOT NULL);
        CREATE TABLE container_settings (id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, updates INTEGER NOT NULL, frequency TEXT NOT NULL,
            restartUnhealthy INTEGER NOT NULL, disableNotifications INTEGER NOT NULL, shutdownDelay INTEGER NOT NULL, shutdownDelaySeconds INTEGER NOT NULL,
            ${late ? 'minAge' : 'minage'} INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE container_groups (id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
        CREATE TABLE container_group_link (id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, container_id INTEGER NOT NULL);
        CREATE TABLE notification_platform (id INTEGER PRIMARY KEY, platform TEXT NOT NULL UNIQUE, parameters TEXT NOT NULL);
        CREATE TABLE notification_trigger (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, label TEXT NOT NULL, description TEXT NOT NULL, event TEXT NOT NULL);
        CREATE TABLE notification_link (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, platform_id INTEGER NOT NULL, platform_parameters TEXT NOT NULL, trigger_ids TEXT NOT NULL);
        CREATE TABLE servers (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, apikey TEXT NOT NULL);
        INSERT INTO settings (name, value) VALUES ('serverName', 'fromUpstream'), ('trivyScanHour', '4'), ('migration', '${migration}');
        INSERT INTO container_settings VALUES (9, '${md5('old')}', 2, '0 3 * * *', 1, 0, 0, 0, 6);
        INSERT INTO container_groups VALUES (1, 'g', 'Group');
        INSERT INTO container_group_link (group_id, container_id) VALUES (1, 9), (1, 9), (1, 99);
        INSERT INTO notification_platform VALUES (1, 'Notifiarr', '{}'), (2, 'Telegram', '');
        INSERT INTO notification_trigger VALUES (1, 'updated', 'Updated', 'd', 'updates');
        INSERT INTO notification_link VALUES (1, 'mine', 1, '{"apikey":"x"}', '[1]');
        INSERT INTO servers VALUES (1, 'Dockwatch', 'http://localhost', 'upstream-key');`);
    return db;
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-'));
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.DOCKWATCH_API_KEY = 'agent-key';
});
afterEach(() => {
    getDb?._close();
    getDb = null;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

// Names and types as upstream's SQLite migrations 001 to 022 leave them
const UPSTREAM_COLUMNS = {
    settings: 'id INTEGER, name TEXT, value TEXT',
    container_settings: 'id INTEGER, hash TEXT, updates INTEGER, frequency TEXT, restartUnhealthy INTEGER, disableNotifications INTEGER, shutdownDelay INTEGER, '
        + 'shutdownDelaySeconds INTEGER, minAge INTEGER, autoRestart INTEGER, autoRestartFrequency TEXT, containerGui TEXT, lastUpdateCronTime INTEGER',
    container_groups: 'id INTEGER, hash TEXT, name TEXT',
    container_group_link: 'id INTEGER, group_id INTEGER, container_id INTEGER',
    notification_platform: 'id INTEGER, platform TEXT, parameters TEXT',
    notification_trigger: 'id INTEGER, name TEXT, label TEXT, description TEXT, event TEXT',
    notification_link: 'id INTEGER, name TEXT, platform_id INTEGER, platform_parameters TEXT, trigger_ids TEXT',
    servers: 'id INTEGER, name TEXT, url TEXT, apikey TEXT',
};

const expectV2Data = (db) => {
    expect(rows(db, 'container_settings')).toEqual([
        expect.objectContaining({ id: 3, hash: md5('web'), updates: 1, frequency: '30 4 * * 1', minAge: 5, containerGui: 'http://gui' }),
        expect.objectContaining({ id: 7, hash: md5('db'), updates: 0, frequency: '', containerGui: null }),
    ]);
    expect(rows(db, 'container_groups')).toEqual([{ id: 2, hash: md5('media'), name: 'media' }]);
    expect(rows(db, 'container_group_link')).toEqual([{ id: 1, group_id: 2, container_id: 7 }]);
    expect(rows(db, 'notification_link')).toEqual([{ id: 4, name: 'chat', platform_id: 3, platform_parameters: '{"url":"http://x"}', trigger_ids: '[1,12]' }]);
    expect(rows(db, 'servers').map((s) => [s.id, s.name, s.apikey])).toEqual([[1, 'Dockwatch', 'agent-key'], [5, 'other', 'k']]);
    expect(settingsOf(db)).toMatchObject({ updatesFrequency: '20 1 * * *', migration: '022' });
};

describe('a new database', () => {
    it("is where upstream looks for it, with its importer's tables and last SQLite migration", () => {
        const db = open();
        expect(files()).toEqual(['dockwatch.db']);
        for (const [table, columns] of Object.entries(UPSTREAM_COLUMNS)) {
            expect(db.pragma(`table_info(${table})`).map((c) => `${c.name} ${c.type}`).join(', ')).toBe(columns);
        }
        expect(settingsOf(db).migration).toBe('022');
        expect(rows(db, 'notification_trigger').map((t) => t.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        // Everything is in the one file
        expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
        expect(warn).not.toHaveBeenCalled();
    });

    it('is not replaced on the next start', () => {
        open().prepare("UPDATE settings SET value = 'x' WHERE name = 'serverName'").run();
        expect(settingsOf(open()).serverName).toBe('x');
        expect(files()).toEqual(['dockwatch.db']);
    });
});

describe('a 2.0 database', () => {
    it('is moved with everything in it, also what is only in its -wal file, and the old one is kept', () => {
        const old = writeV2(legacy());
        expect(fs.statSync(`${legacy()}-wal`).size).toBeGreaterThan(0);
        // As after a killed container: no checkpoint
        const copies = path.join(dir, 'killed');
        fs.mkdirSync(copies);
        for (const end of ['', '-wal']) fs.copyFileSync(`${legacy()}${end}`, path.join(copies, `dockwatch.db${end}`));
        old.close();
        fs.rmSync(legacy());
        for (const end of ['', '-wal']) fs.renameSync(path.join(copies, `dockwatch.db${end}`), `${legacy()}${end}`);

        expectV2Data(open());
        expect(files()).toEqual(['dockwatch.db']);
        const kept = new Database(legacy(), { readonly: true });
        expect(rows(kept, 'containers')).toHaveLength(2);
        kept.close();
    });

    it('is moved when DB_PATH still has the value of the old image', () => {
        writeV2(legacy()).close();
        expectV2Data(open(legacy()));
        expect(files()).toEqual(['dockwatch.db']);
    });

    it('is moved when the new path is given in another form', () => {
        writeV2(legacy()).close();
        expectV2Data(open(path.relative(process.cwd(), target())));
        expect(files()).toEqual(['dockwatch.db']);
    });

    it('is not read again afterwards', () => {
        writeV2(legacy()).close();
        open().prepare('DELETE FROM container_settings').run();
        expect(rows(open(), 'container_settings')).toEqual([]);
    });

    it('is upgraded in place at a DB_PATH of its own, and a copy is kept', () => {
        const file = path.join(dir, 'elsewhere', 'my.db');
        writeV2(file).close();
        expectV2Data(open(file));
        const names = fs.readdirSync(path.dirname(file)).sort();
        expect(names).toEqual(['my.db', expect.stringMatching(/^my\.db\.replaced-\d{14}$/)]);
        const kept = new Database(path.join(path.dirname(file), names[1]), { readonly: true });
        expect(rows(kept, 'containers')).toHaveLength(2);
        kept.close();
        expect(fs.existsSync(path.join(dir, 'database'))).toBe(false);
    });
});

describe('an interrupted move', () => {
    const interruptAt = (method, match) => {
        const real = fs[method];
        const spy = vi.spyOn(fs, method).mockImplementation((...args) => {
            if (match(...args.map(String))) throw new Error('interrupted');
            return real(...args);
        });
        return () => spy.mockRestore();
    };

    it('starts over', () => {
        writeV2(legacy()).close();
        const restore = interruptAt('renameSync', (from, to) => to === target());
        expect(() => open()).toThrow('interrupted');
        restore();
        expect(fs.existsSync(target())).toBe(false);
        // As a kill would leave it
        fs.writeFileSync(`${target()}.new`, 'half');
        fs.writeFileSync(`${target()}.new-journal`, 'half');
        expectV2Data(open());
        expect(files()).toEqual(['dockwatch.db']);
    });

    it('never leaves an in place upgrade without its database', () => {
        writeV2(target()).close();
        const restore = interruptAt('renameSync', (from, to) => to === target());
        expect(() => open()).toThrow('interrupted');
        restore();
        expect(fs.existsSync(target())).toBe(true);
        expectV2Data(open());
    });

    it('does not put a copy in place that has fewer rows', () => {
        const { compare } = require('../../utils/databaseFile.js');
        expect(() => compare({ a: 2 }, { a: 1 })).toThrow('a: 1 of 2 rows');
        expect(() => compare({ a: 2 }, { a: 2, b: 1 })).not.toThrow();
    });
});

describe('does not start empty', () => {
    it.each([
        ['a file that is no database', () => fs.writeFileSync(legacy(), 'x'.repeat(5000)), /not a database/],
        ['another program\'s database', () => new Database(legacy()).exec('CREATE TABLE a (x)').close(), /not a Dockwatch database/],
    ])('from %s', (_, write, message) => {
        write();
        expect(() => open()).toThrow(message);
        expect(fs.existsSync(target())).toBe(false);
        // Nor on the next start
        expect(() => open()).toThrow(message);
    });

    it('from a -wal file without its database, where the database has to be', () => {
        fs.mkdirSync(path.dirname(target()));
        fs.writeFileSync(`${target()}-wal`, 'x');
        expect(() => open()).toThrow(/without/);
    });
});

const noTables = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    new Database(file).exec('CREATE TABLE a (x); DROP TABLE a').close();
};
const emptyFile = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
};

describe('a database without tables', () => {
    it.each([['the old one', noTables, legacy], ['an empty old file', emptyFile, legacy], ['the one in place', noTables, target], ['an empty file in place', emptyFile, target]])('counts as none, and is named: %s', (_, write, at) => {
        write(at());
        expect(settingsOf(open()).migration).toBe('022');
        expect(warnings()).toContain(`${at()} holds no tables`);
        expect(files()).toEqual(['dockwatch.db']);
    });

    it('in place gives way to an old one', () => {
        noTables(target());
        writeV2(legacy()).close();
        expectV2Data(open());
    });
});

it('a -wal file that a deleted old database left does not stop the start', () => {
    fs.writeFileSync(`${legacy()}-wal`, 'x');
    expect(settingsOf(open()).migration).toBe('022');
    expect(warnings()).toContain(`${legacy()}-wal`);
});

// The program in a directory of its own, with another one for the /config of the image
const install = () => {
    const root = path.join(dir, 'app');
    fs.cpSync(path.join(REPO, 'utils'), path.join(root, 'utils'), { recursive: true });
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
    const file = path.join(root, 'utils', 'databaseFile.js');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("= '/config'", `= '${image()}'`));
    return root;
};
const image = () => path.join(dir, 'image');
const program = () => path.join(dir, 'app', 'config');
/** Runs `use` with another CONFIG_PATH. */
const withConfig = (name, use) => {
    const first = dir;
    dir = path.join(first, name);
    try {
        return use();
    } finally {
        dir = first;
    }
};

describe('an old database where 2.0 had it with other paths', () => {
    it('is found in the directory of the program, where 2.0 kept it whatever CONFIG_PATH was', () => {
        const root = install();
        writeV2(path.join(program(), 'dockwatch.db')).close();
        expectV2Data(open(undefined, root));
        expect(files()).toEqual(['dockwatch.db']);
    });

    it('counts before another old one, which is named', () => {
        const root = install();
        writeV2(path.join(program(), 'dockwatch.db')).close();
        writeV2(legacy(), "UPDATE settings SET value = 'other' WHERE key = 'serverName'").close();
        const db = open(undefined, root);
        expect(settingsOf(db).serverName).not.toBe('other');
        expect(warnings()).toContain(legacy());
    });

    it.each([undefined, 'dockwatch.db', 'database/dockwatch.db'])('is moved from where the image had it to CONFIG_PATH, with a DB_PATH of an image or none (%s)', (name) => {
        const root = install();
        writeV2(path.join(image(), 'dockwatch.db')).close();
        expectV2Data(open(name && path.join(image(), name), root));
        expect(files()).toEqual(['dockwatch.db']);
    });

    it('is found when DB_PATH is a new one', () => {
        writeV2(legacy()).close();
        expectV2Data(open(path.join(dir, 'elsewhere', 'my.db')));
    });
});

describe('the current database, when the paths change after the upgrade', () => {
    const other = () => path.join(dir, 'elsewhere', 'my.db');
    const third = () => path.join(dir, 'third', 'my.db');
    const record = () => path.join(dir, 'database-location.json');
    const setName = (value, file, root) => open(file, root).prepare("UPDATE settings SET value = ? WHERE name = 'serverName'").run(value);
    const nameAt = (file, root) => settingsOf(open(file, root)).serverName;

    beforeEach(() => {
        writeV2(legacy()).close();
        setName('current');
        warn.mockClear();
    });

    it('is moved from the default to a new DB_PATH, not the one of 2.0', () => {
        expect(nameAt(other())).toBe('current');
        expect(nameAt(other())).toBe('current');
        expect(warnings()).toBe('');
    });

    it.each([[true, undefined], [false, undefined], [true, 'third'], [false, 'third']])('is moved from a DB_PATH of its own (an old one of 2.0 there: %s) to %s', (old, to) => {
        for (const file of [record(), target(), ...old ? [] : [legacy()]]) fs.rmSync(file);
        setName('custom', other());
        expect(nameAt(to && third())).toBe('custom');
        expect(nameAt(to && third())).toBe('custom');
    });

    it('is found from a new CONFIG_PATH, from any before', () => {
        const root = install();
        writeV2(path.join(program(), 'dockwatch.db')).close();
        withConfig('one', () => setName('first', undefined, root));
        expect(withConfig('two', () => nameAt(undefined, root))).toBe('first');
        withConfig('two', () => setName('second', undefined, root));
        expect(withConfig('three', () => nameAt(undefined, root))).toBe('second');
        // Not the one that was left there
        expect(() => withConfig('one', () => open(undefined, root))).toThrow('more than one');
        fs.rmSync(path.join(dir, 'one', 'database'), { recursive: true });
        withConfig('three', () => setName('last', undefined, root));
        expect(withConfig('one', () => nameAt(undefined, root))).toBe('last');
    });

    it('is moved to a new CONFIG_PATH from the /config of the image', () => {
        const root = install();
        withConfig('image', () => setName('in the image', undefined, root));
        fs.rmSync(target());
        fs.rmSync(record());
        fs.rmSync(legacy());
        expect(nameAt(undefined, root)).toBe('in the image');
    });

    it('is moved back to where it was, if nothing is there now', () => {
        setName('second', other());
        fs.rmSync(target());
        expect(nameAt()).toBe('second');
        expect(nameAt()).toBe('second');
    });

    it('stops the start when DB_PATH leads back to one that was moved, and names both', () => {
        setName('newer', other());
        for (let start = 0; start < 2; start += 1) {
            expect(() => open()).toThrow(target());
            expect(() => open()).toThrow(other());
        }
        expect(nameAt(other())).toBe('newer');
        // As the message says
        fs.rmSync(record());
        expect(nameAt()).toBe('current');
        expect(nameAt()).toBe('current');
    });

    it('stops the start when DB_PATH leads to a database of 2.0, and names both', () => {
        writeV2(other()).close();
        expect(() => open(other())).toThrow(target());
        expect(() => open(other())).toThrow(other());
        fs.rmSync(record());
        expectV2Data(open(other()));
    });

    it.each([
        ['gone', () => fs.renameSync(target(), `${target()}.gone`)],
        ['empty', () => fs.writeFileSync(target(), '')],
        ['damaged', () => fs.writeFileSync(target(), 'x'.repeat(5000))],
    ])('stops the start when it is %s, instead of taking the one of 2.0 again', (_, harm) => {
        harm();
        expect(() => open()).toThrow(target());
        expect(() => open(other())).toThrow(target());
        expect(() => open(other())).toThrow(record());
        expect(fs.existsSync(other())).toBe(false);
        fs.rmSync(record());
        fs.rmSync(target(), { force: true });
        expectV2Data(open());
    });

    it('is found if it still needs a later migration', () => {
        const isCurrent = (db) => Boolean(db.prepare("SELECT 1 FROM migrations WHERE name = '004'").get());
        const migrate = (db) => db.prepare("INSERT INTO migrations (name) VALUES ('004')").run();
        const { prepare } = require('../../utils/databaseFile.js');
        getDb._close();
        // Found by the record, and without one where it is by default
        for (const file of [other(), third()]) {
            prepare(file, { isCurrent, migrate });
            const db = new Database(file, { readonly: true });
            expect(settingsOf(db).serverName).toBe('current');
            expect(isCurrent(db)).toBe(true);
            db.close();
            fs.rmSync(record());
        }
    });

    it('is found without a record too, also if it does not say when it was made', () => {
        open().prepare('UPDATE migrations SET applied_at = NULL').run();
        fs.rmSync(record());
        expect(nameAt(other())).toBe('current');
        expect(nameAt(other())).toBe('current');
        expect(warnings()).toBe('');
    });

    it('is still found after its volume was mounted elsewhere', () => {
        getDb._close();
        fs.mkdirSync(path.join(dir, 'moved'));
        for (const name of ['dockwatch.db', 'database-location.json', 'database']) fs.renameSync(path.join(dir, name), path.join(dir, 'moved', name));
        expect(withConfig('moved', () => nameAt())).toBe('current');
        expect(withConfig('moved', () => nameAt(path.join(dir, 'my.db')))).toBe('current');
    });

    it.each(['before', 'after'])('is not lost when a move is interrupted %s it is in place', (when) => {
        setName('newer', other());
        fs.rmSync(target());
        const { renameSync } = fs;
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === target()) {
                if (when === 'after') renameSync(from, to);
                throw new Error('interrupted');
            }
            return renameSync(from, to);
        });
        expect(() => open()).toThrow('interrupted');
        spy.mockRestore();
        expect(nameAt()).toBe('newer');
        expect(nameAt()).toBe('newer');
    });

    it.each(['', '{"database": "data', '{}', 'null'])('is used with a warning if the record is damaged, which is then repaired (%j)', (text) => {
        fs.writeFileSync(record(), text);
        // It may be anywhere
        expect(() => open(other())).toThrow(record());
        expect(nameAt()).toBe('current');
        expect(warnings()).toContain(record());
        warn.mockClear();
        expect(nameAt(other())).toBe('current');
        expect(warnings()).toBe('');
    });

    it('is used with a warning if the record cannot be written', () => {
        fs.rmSync(record());
        fs.mkdirSync(`${record()}.new`);
        expect(nameAt()).toBe('current');
        expect(warnings()).toContain(record());
    });
});

describe('an old database that cannot be read', () => {
    const broken = (at) => {
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, 'x'.repeat(5000));
    };

    it('is only named if another one is used', () => {
        const root = install();
        writeV2(path.join(program(), 'dockwatch.db')).close();
        broken(legacy());
        expectV2Data(open(undefined, root));
        expect(warnings()).toContain(legacy());
    });

    it('does not matter if there is a current one', () => {
        open().prepare("UPDATE settings SET value = 'current' WHERE name = 'serverName'").run();
        broken(legacy());
        expect(settingsOf(open(path.join(dir, 'my.db'))).serverName).toBe('current');
    });

    it('stops the start if it is the one 2.0 used', () => {
        const root = install();
        broken(path.join(program(), 'dockwatch.db'));
        writeV2(legacy()).close();
        expect(() => open(undefined, root)).toThrow(path.join(program(), 'dockwatch.db'));
    });
});

describe('an old database that was used again after the move', () => {
    const setTime = (file, seconds) => fs.utimesSync(file, seconds, seconds);
    const later = () => Date.now() / 1000 + 3600;

    it.each(['', '-wal'])('is named at each start, with what to do, and not read (%s)', (end) => {
        writeV2(legacy()).close();
        open().prepare("UPDATE settings SET value = 'mine' WHERE name = 'serverName'").run();
        open();
        expect(warnings()).toBe('');
        if (end) fs.writeFileSync(legacy() + end, 'x');
        setTime(legacy() + end, later());
        for (let start = 0; start < 2; start += 1) {
            warn.mockClear();
            expect(settingsOf(open()).serverName).toBe('mine');
            expect(warnings()).toMatch(/was changed or copied after/);
            expect(warnings()).toContain(legacy());
            expect(warnings()).toContain(target());
        }
    });

    it('is not one that was moved again', () => {
        writeV2(legacy()).close();
        open();
        const other = path.join(dir, 'elsewhere', 'my.db');
        setTime(target(), later());
        open(other);
        open(other);
        expect(warnings()).toBe('');
        // Nor one that was copied by hand
        const byHand = path.join(dir, 'by-hand.db');
        fs.rmSync(path.join(dir, 'database-location.json'));
        fs.copyFileSync(other, byHand);
        open(byHand);
        expect(warnings()).toBe('');
    });

    it('can be used by doing what the warning says, and nothing is deleted', () => {
        writeV2(legacy()).close();
        open();
        writeV2(path.join(dir, 'tmp.db'), "UPDATE settings SET value = 'from 2.0' WHERE key = 'serverName'").close();
        fs.renameSync(path.join(dir, 'tmp.db'), legacy());
        setTime(legacy(), Date.now() / 1000 + 5);
        open();
        expect(warnings()).toContain(`rename ${target()}, copy ${legacy()} to ${target()}`);
        expect(warnings()).not.toMatch(/delete/);
        getDb._close();
        fs.renameSync(target(), `${target()}.set-aside`);
        fs.copyFileSync(legacy(), target());
        expect(settingsOf(open()).serverName).toBe('from 2.0');
    });
});

describe('who can read it', () => {
    const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);

    it('is nobody else, if it is new', () => {
        open();
        expect(mode(target())).toBe('600');
    });

    it.each([0o600, 0o640])('is who could read the old one (%o)', (bits) => {
        writeV2(legacy()).close();
        fs.chmodSync(legacy(), bits);
        writeUpstream(target()).close();
        fs.chmodSync(target(), 0o600);
        open();
        expect(mode(target())).toBe(bits.toString(8));
        expect(mode(path.join(dir, 'database', files().find((name) => name.includes('.replaced-'))))).toBe('600');
    });
});

describe('a DB_PATH that is a link', () => {
    it('stays one, and what it leads to is upgraded', () => {
        const file = path.join(dir, 'disk', 'real.db');
        const link = path.join(dir, 'link.db');
        writeV2(file).close();
        fs.symlinkSync(file, link);
        expectV2Data(open(link));
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['real.db', expect.stringContaining('real.db.replaced-')]);
        expectV2Data(open(link));
    });

    it('may lead to a file that is not there yet', () => {
        fs.mkdirSync(path.join(dir, 'disk'));
        const link = path.join(dir, 'link.db');
        fs.symlinkSync('disk/real.db', link);
        open(link);
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(path.join(dir, 'disk', 'real.db'))).toBe(true);
    });

    it('is not taken for an old database if it leads to the one in place', () => {
        open();
        fs.symlinkSync(target(), legacy());
        open().prepare("UPDATE settings SET value = 'mine' WHERE name = 'serverName'").run();
        expect(settingsOf(open()).serverName).toBe('mine');
        expect(warnings()).toBe('');
    });
});

describe('a database that is mounted as a single file', () => {
    // Nothing can be renamed onto a mount
    const mount = (file, code = 'EBUSY') => {
        const { renameSync, readFileSync } = fs;
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === file) throw Object.assign(new Error(`${code}: rename`), { code });
            return renameSync(from, to);
        });
        vi.spyOn(fs, 'readFileSync').mockImplementation((name, ...rest) => (name === '/proc/self/mountinfo'
            ? `1 2 0:1 / / rw - ext4 a rw\n3 1 0:1 /x ${file.replaceAll(' ', String.raw`\040`)} rw - ext4 a rw\n` : readFileSync(name, ...rest)));
    };
    const copies = (file) => fs.readdirSync(path.dirname(file)).filter((name) => name !== path.basename(file));

    it.each(['EBUSY', 'EXDEV'])('is upgraded in the file itself, once (%s)', (code) => {
        const file = path.join(dir, 'single', 'my.db');
        writeV2(file).close();
        const { ino } = fs.statSync(file);
        mount(file, code);
        expectV2Data(open(file));
        expectV2Data(open(file));
        expect(fs.statSync(file).ino).toBe(ino);
        expect(copies(file)).toEqual([expect.stringMatching(/^my\.db\.replaced-\d{14}$/)]);
    });

    it('is filled if it is empty', () => {
        const file = path.join(dir, 'single', 'my.db');
        emptyFile(file);
        mount(file);
        expect(rows(open(file), 'notification_trigger')).toHaveLength(12);
        expect(copies(file)).toEqual([]);
    });

    it('stays in use at the old path, as only that file outlives the container', () => {
        const at = path.join(dir, 'a b');
        fs.mkdirSync(at);
        dir = at;
        writeV2(legacy()).close();
        mount(legacy());
        expectV2Data(open(legacy()));
        expect(fs.existsSync(target())).toBe(false);
        expect(warnings()).toMatch(/single file/);
        expectV2Data(open());
    });

    it('leaves no copy per start if it cannot be upgraded', () => {
        const file = path.join(dir, 'single', 'my.db');
        writeV2(file).close();
        const { renameSync } = fs;
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === file) throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
            return renameSync(from, to);
        });
        for (let start = 0; start < 2; start += 1) expect(() => open(file)).toThrow('EPERM');
        expect(copies(file)).toEqual([]);
    });
});

describe('a database upstream left there', () => {
    it('is taken over with its settings, and a copy is kept', () => {
        writeUpstream(target()).close();
        const db = open();
        expect(rows(db, 'container_settings')).toEqual([expect.objectContaining({ id: 9, hash: md5('old'), restartUnhealthy: 1, minAge: 6, autoRestart: 0, autoRestartFrequency: '0 2 * * *' })]);
        // One link was there twice, one had no container
        expect(rows(db, 'container_group_link')).toEqual([{ id: 1, group_id: 1, container_id: 9 }]);
        expect(settingsOf(db)).toMatchObject({ serverName: 'fromUpstream', backupTime: '03:00', migration: '022' });
        expect(rows(db, 'notification_platform').map((p) => p.platform)).toEqual(['Notifiarr', 'Telegram', 'Mattermost']);
        expect(rows(db, 'notification_platform')[1].parameters).toContain('botToken');
        expect(rows(db, 'notification_trigger').map((r) => r.name)).toContain('backup');
        expect(rows(db, 'notification_link')[0]).toMatchObject({ name: 'mine', platform_id: 1 });
        expect(rows(db, 'servers')[0]).toMatchObject({ id: 1, apikey: 'agent-key' });
        const kept = files().find((name) => name.startsWith('dockwatch.db.replaced-'));
        const copy = new Database(path.join(dir, 'database', kept), { readonly: true });
        expect(rows(copy, 'servers')[0].apikey).toBe('upstream-key');
        copy.close();
        expect(warnings()).toContain(kept);
    });

    it('is taken over from an older migration too', () => {
        writeUpstream(target(), '016').close();
        const db = open();
        expect(rows(db, 'container_settings')[0].minAge).toBe(6);
        expect(settingsOf(db)).toMatchObject({ migration: '022', securityScanHour: '4' });
    });

    it("gives way to the agent's own 2.0 database, but is kept", () => {
        writeUpstream(target()).close();
        writeV2(legacy()).close();
        expectV2Data(open());
        const kept = files().filter((name) => name !== 'dockwatch.db');
        expect(kept).toEqual([expect.stringMatching(/^dockwatch\.db\.replaced-\d{14}$/)]);
        const copy = new Database(path.join(dir, 'database', kept[0]), { readonly: true });
        expect(settingsOf(copy).serverName).toBe('fromUpstream');
        copy.close();
        expect(warnings()).toContain(kept[0]);
        // And that was once
        open();
        expect(files()).toHaveLength(2);
    });
});

it('warns when a full Dockwatch has run on the volume', () => {
    fs.mkdirSync(path.join(dir, 'database', 'mysql'), { recursive: true });
    open();
    expect(warnings()).toMatch(/WARNING.*full Dockwatch.*are not read/);
});

describe('data upstream would refuse', () => {
    const long = '1,2,3,4,5,6,7,8,9,10,11,12 4 * * *';
    const violate = `
        INSERT INTO containers (id, hash, updates, frequency) VALUES (20, 'long', 1, '${long}'), (21, 'spaces', 1, '0   4   *   *                  1-5');
        INSERT INTO containers (id, hash, shutdownDelaySeconds, updates, minAge) VALUES (22, 'numbers', 99999, NULL, 'soon');
        INSERT INTO groups_ (id, hash, name) VALUES (30, '${md5('media')}', 'media'), (31, '${md5('media')}', 'renamed');
        INSERT INTO notification_links (id, name, platform, platform_parameters, trigger_ids) VALUES (40, 'chat', 3, '{}', '[]'), (41, 'Chat', 3, '{}', '[]'), (42, 'chat (2)', 3, '{}', '[]');
        INSERT INTO servers (id, name, url, apikey) VALUES (50, 'other', 'http://p', 'k'), (51, '${'n'.repeat(200)}', 'http://q', 'k');
        UPDATE settings SET value = '${long}' WHERE key = 'updatesFrequency';
        UPDATE settings SET value = NULL WHERE key = 'websocketUrl';`;

    it('is changed to what it accepts, keeps every row, and is named in the log', () => {
        writeV2(legacy(), violate).close();
        const db = open();
        const byId = (table) => Object.fromEntries(rows(db, table).map((r) => [r.id, r]));
        const containers = byId('container_settings');
        // Checked only, not updated at a time nobody chose
        expect(containers[20]).toMatchObject({ frequency: '0 2 * * *', updates: 2 });
        expect(containers[21]).toMatchObject({ frequency: '0 4 * * 1-5', updates: 1 });
        expect(containers[22]).toMatchObject({ shutdownDelaySeconds: 32767, updates: 0, minAge: 0 });
        expect(Object.values(byId('container_groups')).map((g) => [g.id, g.name, g.hash])).toEqual([
            [2, 'media', md5('media')], [30, 'media (2)', md5('media (2)')], [31, 'renamed', md5('renamed')]]);
        expect(Object.values(byId('notification_link')).map((l) => l.name)).toEqual(['chat', 'chat (3)', 'Chat (4)', 'chat (2)']);
        expect(Object.values(byId('servers')).map((s) => s.name)).toEqual(['Dockwatch', 'other', 'other (2)', 'n'.repeat(150)]);
        expect(settingsOf(db)).toMatchObject({ updatesFrequency: '0 2 * * *', websocketUrl: '' });
        expect(warnings()).toContain(long);
        expect(warnings()).toContain('chat (3)');

        warn.mockClear();
        open();
        expect(warn).not.toHaveBeenCalled();
    });

    const a = 'a'.repeat(100);
    const n = 'n'.repeat(150);

    it('does not cost a row or a group link when hashes or names are the same once cut', () => {
        writeV2(legacy(), `
            INSERT INTO containers (id, hash, updates) VALUES (60, '${a}x', 2), (61, '${a}y', 3);
            INSERT INTO groups_ (id, hash, name) VALUES (70, '${md5('g')}', 'g');
            INSERT INTO group_container_links (group_id, container_id) VALUES (70, 60), (70, 61);
            INSERT INTO settings (key, value) VALUES ('${n}1', 'one'), ('${n}2', 'two'), ('UPDATES', 'three');`).close();
        const db = open();
        expect(rows(db, 'container_settings').filter((r) => r.id >= 60).map((r) => [r.id, r.hash, r.updates])).toEqual([[60, a, 2], [61, md5(`${a}y`), 3]]);
        expect(rows(db, 'container_group_link').filter((r) => r.group_id === 70).map((r) => r.container_id)).toEqual([60, 61]);
        expect(settingsOf(db)).toMatchObject({ [n]: 'one', [`${'n'.repeat(146)} (2)`]: 'two', 'UPDATES (2)': 'three' });
        expect(settingsOf(db).updates).not.toBe('three');
    });

    // Changed one at a time, where the old values of the others are still in the way
    it('is also changed in a database that is in place', () => {
        open().exec(`
            INSERT INTO container_settings (id, hash) VALUES (60, '${a}x'), (61, '${a}'), (62, '${a}y'), (63, '${a.toUpperCase()}');
            INSERT INTO settings (name, value) VALUES ('${n}1', 'one'), ('${n}', 'two'), ('${n.toUpperCase()}', 'three');
            INSERT INTO servers (id, name, url, apikey) VALUES (50, '${n}1', 'http://p', 'k'), (51, '${n}', 'http://q', 'k');`);
        const db = open();
        expect(rows(db, 'container_settings').filter((r) => r.id >= 60).map((r) => r.hash)).toEqual([md5(`${a}x`), a, md5(`${a}y`), md5(a.toUpperCase())]);
        expect(settingsOf(db)[n]).toBe('two');
        expect(Object.values(settingsOf(db))).toEqual(expect.arrayContaining(['one', 'three']));
        expect(rows(db, 'servers').find((r) => r.id === 51).name).toBe(n);
    });
});
