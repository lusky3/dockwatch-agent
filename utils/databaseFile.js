// Where the database is, and how an older one gets there. A database is only ever
// put in place complete: it is built and checked next to its place, then renamed.
// What it was made from stays, so an interrupted move can start over.
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, followLinks, keepAccess, replaceFile } = require('./fileStore');
const { name: UPSTREAM_TABLES } = require('./migrations/003_upstream_sqlite');

// Where settings and databases may be: here, in the program's own directory (2.0
// without a DB_PATH, whatever CONFIG_PATH was), and in the image
const PROGRAM_DIR = path.join(__dirname, '..', 'config');
const IMAGE_DIR = '/config';
const DIRS = [CONFIG_DIR, PROGRAM_DIR, IMAGE_DIR];

// Where upstream Dockwatch looks for a database to import
const defaultIn = (dir) => path.join(dir, 'database', 'dockwatch.db');
// Where versions before 2.1 kept it
const oldIn = (dir) => path.join(dir, 'dockwatch.db');
const DEFAULT_FILE = defaultIn(CONFIG_DIR);
const OLD_FILE = oldIn(CONFIG_DIR);

const warn = (message) => console.warn(`WARNING: ${message}`);

/** Whether the file itself is a mount, and not only a directory it is in. */
function isMounted(file) {
    try {
        const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((line) => line.split(' ')[4]);
        return mounts.includes(path.resolve(file).replaceAll(' ', String.raw`\040`));
    } catch {
        return false;
    }
}

/** The database to use. DB_PATH may still be what an image set, when a tool copied its environment. */
function databasePath() {
    const configured = process.env.DB_PATH;
    const defaults = [CONFIG_DIR, IMAGE_DIR].flatMap((dir) => [defaultIn(dir), oldIn(dir)]);
    if (configured && !defaults.some((file) => path.resolve(file) === path.resolve(configured))) return followLinks(configured);
    if (!fs.existsSync(DEFAULT_FILE) && isMounted(OLD_FILE)) {
        // Moved, it would be gone with the container
        warn(`${OLD_FILE} is mounted as a single file, so the database stays there. A full Dockwatch cannot import it from there. Mount ${CONFIG_DIR} as a directory.`);
        return OLD_FILE;
    }
    return followLinks(DEFAULT_FILE);
}

const real = (file) => followLinks(path.resolve(file));
const otherThan = (file, places) => [...new Set(places.map((place) => path.resolve(place)))].filter((place) => real(place) !== real(file));
/** Where 2.0 may have left its database. What it would have used comes first. */
const oldFiles = (file) => otherThan(file, [PROGRAM_DIR, IMAGE_DIR, CONFIG_DIR].map(oldIn));

const tablesOf = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map((row) => row.name);

const quote = (name) => `"${name.replaceAll('"', '""')}"`;

const countRows = (db) => Object.fromEntries(tablesOf(db).map((table) => [table, db.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).get().count]));

/** Throws unless `copy` has every row that `original` has. */
function compare(original, copy) {
    const short = Object.keys(original).filter((table) => copy[table] !== original[table]);
    if (short.length) throw new Error(`the copy is not complete (${short.map((table) => `${table}: ${copy[table] ?? 0} of ${original[table]} rows`).join(', ')})`);
}

/** 'agent' or 'upstream', by who made the database, or 'empty'. Throws for any other. */
function kindOf(db, file) {
    const tables = tablesOf(db);
    const has = (...names) => names.every((name) => tables.includes(name));
    if (!tables.length) return 'empty';
    if (has('migrations', 'container_settings') || has('settings', 'containers')) return 'agent';
    if (has('settings', 'container_settings', 'servers')) return 'upstream';
    throw new Error(`${file} is not a Dockwatch database`);
}

/** A -wal or -journal file whose database is gone. */
const orphanOf = (file) => (fs.existsSync(file) ? undefined : ['-wal', '-journal'].map((end) => file + end).find((side) => fs.existsSync(side)));

function withDatabase(file, use, options) {
    const db = new Database(file, { fileMustExist: true, ...options });
    try {
        return use(db);
    } catch (error) {
        // SQLite's own messages do not say which file they are about
        if (error.code?.startsWith('SQLITE_')) error.message = `${file}: ${error.message}`;
        throw error;
    } finally {
        db.close();
    }
}

function sync(file) {
    const fd = fs.openSync(file, fs.statSync(file).isDirectory() ? 'r' : 'r+');
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function removeWithSideFiles(file) {
    for (const end of ['', '-journal', '-wal', '-shm']) fs.rmSync(file + end, { force: true });
}

const timestamp = () => new Date().toISOString().replaceAll(/\D/g, '').slice(0, 14);

/** Copies a database that is about to be replaced, and returns the copy's path. */
function keepCopy(file) {
    // Into the one file. Side files left behind would be applied to the new database.
    // This fails if another program has the database open.
    withDatabase(file, (db) => db.pragma('journal_mode = DELETE'));
    const base = `${file}.replaced-${timestamp()}`;
    let copy = base;
    for (let n = 2; fs.existsSync(copy); n += 1) copy = `${base}-${n}`;
    const partial = `${file}.keep`;
    // Its permissions would be kept
    fs.rmSync(partial, { force: true });
    fs.copyFileSync(file, partial);
    keepAccess(partial, fs.statSync(file));
    sync(partial);
    fs.renameSync(partial, copy);
    return copy;
}

/** Replaces what is in the database at `file` with what is in the one at `fresh`, all or nothing. */
function fill(file, fresh) {
    withDatabase(file, (db) => {
        db.pragma('foreign_keys = OFF');
        db.prepare('ATTACH ? AS fresh').run(fresh);
        db.transaction(() => {
            for (const table of tablesOf(db)) db.exec(`DROP TABLE ${quote(table)}`);
            const parts = db.prepare("SELECT type, name, sql FROM fresh.sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all();
            const tables = parts.filter(({ type }) => type === 'table');
            for (const { sql } of tables) db.exec(sql);
            for (const { name } of tables) db.exec(`INSERT INTO main.${quote(name)} SELECT * FROM fresh.${quote(name)}`);
            for (const { sql } of parts.filter(({ type }) => type !== 'table')) db.exec(sql);
            // The highest ids so far, which the inserts set only from the rows that are left
            db.exec('DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM fresh.sqlite_sequence');
        })();
    });
}

function put(fresh, file) {
    try {
        fs.renameSync(fresh, file);
    } catch (error) {
        // Nothing can take the place of a file that is a mount itself
        if (!['EBUSY', 'EXDEV'].includes(error.code)) throw error;
        fill(file, fresh);
        withDatabase(fresh, (from) => withDatabase(file, (to) => compare(countRows(from), countRows(to))));
        removeWithSideFiles(fresh);
    }
    sync(path.dirname(file));
}

/**
 * Puts a database at `file`, made from the one at `source` if there is one.
 * @param {boolean} keep  whether what is there now is to be kept as a copy
 * @param {(db, kind) => void} migrate  brings the new one up to date
 * @returns {string|null} the copy
 */
function build(file, source, keep, migrate) {
    const fresh = `${file}.new`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    removeWithSideFiles(fresh);
    // It holds keys and passwords: nobody may read it who could not read the old one
    fs.closeSync(fs.openSync(fresh, 'wx', 0o600));
    if (source) keepAccess(fresh, fs.statSync(source));

    let kind = 'new';
    if (source) {
        kind = withDatabase(source, (db) => {
            // Unlike a copy of the file, this has what is still in the -wal file
            db.prepare('VACUUM INTO ?').run(fresh);
            withDatabase(fresh, (copy) => compare(countRows(db), countRows(copy)));
            return kindOf(db, source);
        });
    }
    withDatabase(fresh, (db) => {
        db.pragma('journal_mode = DELETE');
        migrate(db, kind);
        const problems = db.pragma('integrity_check', { simple: true });
        if (problems !== 'ok') throw new Error(`the new database is damaged: ${problems}`);
        if (db.pragma('foreign_key_check').length) throw new Error('the new database has links that lead nowhere');
    });
    sync(fresh);

    const kept = keep ? keepCopy(file) : null;
    try {
        put(fresh, file);
    } catch (error) {
        // Not one more copy at each start
        if (kept && fs.readFileSync(kept).equals(fs.readFileSync(file))) fs.rmSync(kept);
        removeWithSideFiles(fresh);
        throw error;
    }
    return kept;
}

/** Who made the database at `file`: null without one, or without anything in it. */
function inspect(file) {
    const orphan = orphanOf(file);
    if (orphan) warn(`${orphan} belongs to a database that is not there any more. It is not used.`);
    if (!fs.existsSync(file)) return null;
    const kind = withDatabase(file, (db) => kindOf(db, file));
    if (kind !== 'empty') return kind;
    warn(`${file} holds no tables, so it counts as no database. If it was copied from elsewhere, ${path.basename(file)}-wal and ${path.basename(file)}-journal belong to it.`);
    return null;
}

/** Whether the agent made it, or moved it here, in 2.1 or later. Newer migrations may be missing. */
const isLive = (file) => fs.existsSync(file) && withDatabase(file, (db) => kindOf(db, file) === 'agent' && movedAt(db) !== undefined, { readonly: true });

/** When a database of 2.0 became this one, in seconds. Undefined if it did not, null if it does not say. */
function movedAt(db) {
    if (!tablesOf(db).includes('migrations')) return undefined;
    return db.prepare("SELECT CAST(strftime('%s', applied_at) AS INTEGER) FROM migrations WHERE name = ?").pluck().get(UPSTREAM_TABLES);
}

// After each start, a file in CONFIG_DIR says where the database is, for when DB_PATH
// or CONFIG_PATH is changed. Paths in that directory are relative, as it may be a
// volume that is mounted elsewhere the next time.
const recordIn = (dir) => path.join(dir, 'database-location.json');

/** @returns {{file: string, database: string, movingTo?: string}|null} */
function readRecord(dir) {
    const file = recordIn(dir);
    if (!fs.existsSync(file)) return null;
    try {
        const { database, movingTo } = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { file, database: real(path.resolve(dir, database)), movingTo: movingTo && real(path.resolve(dir, movingTo)) };
    } catch (error) {
        throw new Error(`${file}, which says where the database is, cannot be read (${error.message}). Set DB_PATH to where the database is, or delete ${file} to go on without it.`);
    }
}

function writeRecord(dir, database, movingTo) {
    const pathIn = (file) => {
        const relative = path.relative(real(dir), real(file));
        return relative.startsWith('..') ? real(file) : relative;
    };
    const text = JSON.stringify({ database: pathIn(database), movingTo: movingTo && pathIn(movingTo) });
    const file = recordIn(dir);
    try {
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) replaceFile(file, text);
    } catch (error) {
        warn(`${file} could not be written (${error.message}). It would say that the database is ${database}. If you change DB_PATH or CONFIG_PATH, check which one is used.`);
    }
}

/** The CONFIG_DIR that a database belongs to by default. */
const homeOf = (database) => path.dirname(path.basename(path.dirname(database)) === 'database' ? path.dirname(database) : database);

/** The last place, if a database was moved on from where the record says with another CONFIG_PATH. */
function followRecords(record) {
    const seen = [];
    for (let next = record; next && !seen.includes(next.database); next = readRecord(homeOf(next.database))) {
        seen.push(next.database);
        record = next;
    }
    return record;
}

function firstRecord(file, kind) {
    try {
        const own = readRecord(CONFIG_DIR);
        // One of another directory does not count against a database that is in place
        if (own || kind === 'agent') return own;
    } catch (error) {
        if (kind !== 'agent') throw error;
        warn(`${error.message} The one at ${file} is used.`);
        return null;
    }
    return DIRS.map(readRecord).find(Boolean) ?? null;
}

/** The database in use up to now, if the records say it is not at `file`. Throws if it is not clear which one that is. */
function findRecorded(file, kind) {
    const first = firstRecord(file, kind);
    // The move was complete, but not recorded any more
    if (!first || (first.movingTo === real(file) && isLive(file))) return null;
    const { file: record, database } = followRecords(first);
    if (database === real(file) && kind === 'agent') return null;

    let problem = 'there is none';
    try {
        if (fs.existsSync(database) && withDatabase(database, (db) => kindOf(db, database)) === 'agent') problem = null;
    } catch (error) {
        problem = `it cannot be used: ${error.message}`;
    }
    if (problem) {
        throw new Error(`${record} says that the database is ${database}, but ${problem}. Put it back. If it is somewhere else now, or to go on without it, set DB_PATH to the one to use and delete ${record}. `
            + 'If none is there then, the agent takes one of an earlier version, or starts with a new one.');
    }
    if (kind === 'agent') {
        throw new Error(`there is more than one database: ${file}, and ${database}, which was used last (${record}). `
            + `To go on with ${database}, set DB_PATH to it, or rename ${file} to have it moved there. To use ${file} instead, delete ${record}.`);
    }
    return database;
}

/** A database to use when there is no record. One that would have been used stops the start if it is broken. */
function findUnrecorded(file) {
    const current = otherThan(file, DIRS.map(defaultIn));
    let chosen = null;
    for (const place of [...current, ...oldFiles(file)]) {
        // One of 2.0 is only what is left of a current one
        if (current.includes(chosen) && !current.includes(place)) break;
        try {
            if (!inspect(place) || (current.includes(place) && !isLive(place))) continue;
        } catch (error) {
            if (!chosen) throw error;
            warn(`${place} cannot be used, and is not needed: ${error.message}`);
            continue;
        }
        if (chosen) warn(`there is more than one old database. ${chosen} is used, and not ${place}.`);
        chosen ??= place;
    }
    return chosen;
}

/** Records that the database is at `file` now, also in the other directories that lead to where it was. */
function recordMove(file, source) {
    const leadsTo = (dir) => {
        try {
            return readRecord(dir)?.database === real(source);
        } catch {
            return false;
        }
    };
    const home = source && homeOf(source);
    const others = source ? [...DIRS, home].filter((dir) => leadsTo(dir) || (DIRS.includes(dir) && dir === home)) : [];
    for (const dir of new Set([...others, CONFIG_DIR])) writeRecord(dir, file);
}

/**
 * Makes sure there is an up to date database at `file`.
 * @param {(db) => boolean} isCurrent  whether one made by the agent needs no migration
 */
function prepare(file, { isCurrent, migrate }) {
    // SQLite would apply it to the new database, or delete it
    const orphan = orphanOf(file);
    if (orphan) throw new Error(`${orphan} is there without ${file}, which it belongs to. Put that back, or delete ${orphan} to do without it.`);

    const kind = inspect(file);
    const recorded = findRecorded(file, kind);
    if (kind === 'agent' && withDatabase(file, isCurrent)) {
        warnOfLaterUse(file);
        recordMove(file);
    } else {
        if (recorded) writeRecord(CONFIG_DIR, recorded, file);
        // The agent's own data is newer than what upstream left there before the agent came
        moveOrUpgrade(file, kind, recorded ?? (kind === 'agent' ? null : findUnrecorded(file)), migrate);
    }
}

function moveOrUpgrade(file, kind, old, migrate) {
    const kept = build(file, old ?? (kind && file), Boolean(kind), migrate);
    if (old) console.log(`The database was moved from ${old} to ${file}. The old file is kept, and no longer used.`);
    if (kept && kind === 'upstream') {
        warn(old
            ? `${file} held a database of a full Dockwatch. The agent's own took its place. The other one was kept as ${kept}.`
            : `${file} was made by a full Dockwatch. The agent uses its settings and schedules from now on, with its own API key. A copy from before was kept as ${kept}.`);
    } else if (kept) {
        console.log(`The database ${file} was upgraded. A copy from before was kept as ${kept}.`);
    }
    recordMove(file, old);
}

function inUse(file) {
    try {
        return isLive(file);
    } catch {
        return false;
    }
}

/** After going back to 2.0, which writes to the old file, and then coming here again. */
function warnOfLaterUse(file) {
    const at = withDatabase(file, movedAt) ?? Infinity;
    const lastChange = (old) => Math.max(...[old, `${old}-wal`].map((name) => fs.statSync(name, { throwIfNoEntry: false })?.mtimeMs ?? 0));
    for (const old of oldFiles(file)) {
        // In whole seconds, as SQLite stores times
        if (!fs.existsSync(old) || Math.floor(lastChange(old) / 1000) <= at) continue;
        // One that this version used is not from going back
        if (inUse(old)) continue;
        warn(`${old} was changed or copied after ${file} was made. If an earlier version of the agent has run since, its changes are not used. `
            + `To use them instead of what was set here since: stop the agent, rename ${file}, copy ${old} to ${file} (and ${old}-wal to ${file}-wal, if there is one), and start it. `
            + `To go on with what is set here, and without this warning: rename ${old}.`);
    }
}

/** A full Dockwatch reads the agent's database once, and then keeps its data here. */
function warnOfFullDockwatch(file) {
    const mysql = [file, DEFAULT_FILE].map((database) => path.join(path.dirname(database), 'mysql')).find((directory) => fs.existsSync(directory));
    if (mysql) {
        warn(`a full Dockwatch has run on this volume (${mysql}). Changes made there are not read by the agent, which goes on with its own settings and schedules in ${file}. Check them.`);
    }
}

module.exports = { databasePath, prepare, compare, warnOfFullDockwatch };
