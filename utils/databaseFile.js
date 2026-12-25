// Where the database is, and how an older one gets there. A database is only ever
// put in place complete: it is built and checked next to its place, then renamed.
// What it was made from stays, so an interrupted move can start over.
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR } = require('./fileStore');

// Where upstream Dockwatch looks for a database to import
const DEFAULT_FILE = path.join(CONFIG_DIR, 'database', 'dockwatch.db');
// Where versions before 2.1 kept it
const OLD_FILE = path.join(CONFIG_DIR, 'dockwatch.db');

const warn = (message) => console.warn(`WARNING: ${message}`);

/** The database to use. DB_PATH may still be what the old image set, when a tool copied its environment. */
function databasePath() {
    const configured = process.env.DB_PATH;
    if (!configured || [OLD_FILE, DEFAULT_FILE].some((file) => path.resolve(file) === path.resolve(configured))) return DEFAULT_FILE;
    return configured;
}

const tablesOf = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map((row) => row.name);

const countRows = (db) => Object.fromEntries(tablesOf(db).map((table) => [table, db.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`).get().count]));

/** Throws unless `copy` has every row that `original` has. */
function compare(original, copy) {
    const short = Object.keys(original).filter((table) => copy[table] !== original[table]);
    if (short.length) throw new Error(`the copy is not complete (${short.map((table) => `${table}: ${copy[table] ?? 0} of ${original[table]} rows`).join(', ')})`);
}

/** 'agent' or 'upstream', by who made the database. Throws for any other. */
function kindOf(db, file) {
    const tables = tablesOf(db);
    const has = (...names) => names.every((name) => tables.includes(name));
    if (!tables.length) {
        throw new Error(`${file} holds no tables. If it was copied, copy ${path.basename(file)}-wal and ${path.basename(file)}-journal with it. To start with a new database, delete it.`);
    }
    if (has('migrations', 'container_settings') || has('settings', 'containers')) return 'agent';
    if (has('settings', 'container_settings', 'servers')) return 'upstream';
    throw new Error(`${file} is not a Dockwatch database`);
}

function assertComplete(file) {
    for (const end of ['-wal', '-journal']) {
        if (!fs.existsSync(file) && fs.existsSync(file + end)) throw new Error(`${file}${end} is there without ${file}, which it belongs to`);
    }
}

function withDatabase(file, use) {
    const db = new Database(file, { fileMustExist: true });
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
    fs.copyFileSync(file, partial);
    sync(partial);
    fs.renameSync(partial, copy);
    return copy;
}

/**
 * Puts a database at `file`, made from the one at `source` if there is one.
 * @param {(db, kind) => void} migrate  brings the new one up to date
 */
function build(file, source, migrate) {
    const fresh = `${file}.new`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    removeWithSideFiles(fresh);

    let kind = 'new';
    if (source) {
        kind = withDatabase(source, (db) => {
            const found = kindOf(db, source);
            // Unlike a copy of the file, this has what is still in the -wal file
            db.prepare('VACUUM INTO ?').run(fresh);
            withDatabase(fresh, (copy) => compare(countRows(db), countRows(copy)));
            return found;
        });
    }
    const db = new Database(fresh);
    try {
        db.pragma('journal_mode = DELETE');
        migrate(db, kind);
        const problems = db.pragma('integrity_check', { simple: true });
        if (problems !== 'ok') throw new Error(`the new database is damaged: ${problems}`);
        if (db.pragma('foreign_key_check').length) throw new Error('the new database has links that lead nowhere');
    } finally {
        db.close();
    }
    sync(fresh);

    const kept = fs.existsSync(file) ? keepCopy(file) : null;
    fs.renameSync(fresh, file);
    sync(path.dirname(file));
    return kept;
}

/**
 * Makes sure there is an up to date database at `file`.
 * @param {(db) => boolean} isCurrent  whether one made by the agent needs no migration
 */
function prepare(file, { isCurrent, migrate }) {
    const old = file === DEFAULT_FILE ? OLD_FILE : null;
    [file, old].filter(Boolean).forEach(assertComplete);

    const [kind, current] = fs.existsSync(file) ? withDatabase(file, (db) => [kindOf(db, file), isCurrent(db)]) : [null, false];
    if (current) return;

    // The agent's own data is newer than what upstream left there before the agent came
    const fromOld = kind !== 'agent' && old && fs.existsSync(old);
    const source = fromOld ? old : kind && file;
    const kept = build(file, source, migrate);
    if (fromOld) console.log(`The database was moved from ${old} to ${file}. The old file is kept, and no longer used.`);
    if (kept && kind === 'upstream') {
        warn(fromOld
            ? `${file} held a database of a full Dockwatch. The agent's own took its place. The other one was kept as ${kept}.`
            : `${file} was made by a full Dockwatch. The agent uses its settings and schedules from now on, with its own API key. A copy from before was kept as ${kept}.`);
    } else if (kept) {
        console.log(`The database ${file} was upgraded. A copy from before was kept as ${kept}.`);
    }
}

/** A full Dockwatch reads the agent's database once, and then keeps its data here. */
function warnOfFullDockwatch(file) {
    const mysql = path.join(path.dirname(file), 'mysql');
    if (fs.existsSync(mysql)) {
        warn(`a full Dockwatch has run on this volume (${mysql}). Changes made there are not read by the agent, which goes on with its own settings and schedules in ${file}. Check them.`);
    }
}

module.exports = { databasePath, prepare, compare, warnOfFullDockwatch };
