// Where the database is, and how an older one gets there. A database is only ever
// put in place complete: it is built and checked next to its place, then renamed.
// What it was made from stays, so an interrupted move can start over.
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const { CONFIG_DIR, followLinks, keepAccess, replaceFile } = require('./fileStore');

// Where upstream Dockwatch looks for a database to import
const DEFAULT_FILE = path.join(CONFIG_DIR, 'database', 'dockwatch.db');
// Where versions before 2.1 kept it. Without a DB_PATH that was in the program's
// own directory, whatever CONFIG_PATH was.
const OLD_FILE = path.join(CONFIG_DIR, 'dockwatch.db');
const PROGRAM_DIR = path.join(__dirname, '..', 'config');
const PROGRAM_FILE = path.join(PROGRAM_DIR, 'dockwatch.db');
// Where the current one may be, if DB_PATH or CONFIG_PATH is new
const CURRENT_FILES = [DEFAULT_FILE, path.join(PROGRAM_DIR, 'database', 'dockwatch.db')];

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

/** The database to use. DB_PATH may still be what the old image set, when a tool copied its environment. */
function databasePath() {
    const configured = process.env.DB_PATH;
    const isDefault = !configured || [OLD_FILE, DEFAULT_FILE].some((file) => path.resolve(file) === path.resolve(configured));
    if (!isDefault) return followLinks(configured);
    if (!fs.existsSync(DEFAULT_FILE) && isMounted(OLD_FILE)) {
        // Moved, it would be gone with the container
        warn(`${OLD_FILE} is mounted as a single file, so the database stays there. A full Dockwatch cannot import it from there. Mount ${CONFIG_DIR} as a directory.`);
        return OLD_FILE;
    }
    return followLinks(DEFAULT_FILE);
}

/** Where an older version may have left the database that belongs at `file`. What it would have used comes first. */
function oldFiles(file) {
    const configured = process.env.DB_PATH;
    const places = [OLD_FILE, PROGRAM_FILE];
    // As the images set it: /config/dockwatch.db before, /config/database/dockwatch.db now
    if (!configured) places.reverse();
    else if (path.basename(path.dirname(path.resolve(configured))) === 'database') places.unshift(path.join(path.dirname(path.resolve(configured)), '..', 'dockwatch.db'));
    return otherThan(file, places);
}

const real = (file) => followLinks(path.resolve(file));
const otherThan = (file, places) => [...new Set(places.map((place) => path.resolve(place)))].filter((place) => real(place) !== real(file));

// When a database is moved, a note next to the one that stays says where to. The
// path in it is relative, as the volume may be mounted elsewhere the next time.
const noteOf = (file) => `${real(file)}.moved`;

/** @returns {{to: string, changed: number, pending: boolean}|null} */
function readNote(file) {
    const note = noteOf(file);
    if (!fs.existsSync(note)) return null;
    try {
        const { to, changed, pending } = JSON.parse(fs.readFileSync(note, 'utf8'));
        return { to: real(path.resolve(path.dirname(note), to)), changed: Number(changed) || 0, pending: Boolean(pending) };
    } catch (error) {
        throw new Error(`${note} cannot be read (${error.message}). It says where the database went. Correct it, or delete it to use ${file}.`);
    }
}

/** @param {boolean} pending  whether the database is not in its new place yet */
function writeNote(file, to, pending) {
    const note = noteOf(file);
    try {
        replaceFile(note, JSON.stringify({ to: path.relative(path.dirname(note), real(to)), changed: lastChange(file), pending }));
    } catch (error) {
        warn(`${note} could not be written (${error.message}). It would say that the database is now ${to}. If you change DB_PATH or CONFIG_PATH, check which one is used.`);
    }
}

/** In whole seconds, as SQLite stores times. */
const lastChange = (file) => Math.floor(Math.max(...[file, `${file}-wal`].map((name) => fs.statSync(name, { throwIfNoEntry: false })?.mtimeMs ?? 0)) / 1000);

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

    const moved = source && source !== file;
    const kept = keep ? keepCopy(file) : null;
    try {
        if (moved) writeNote(source, file, true);
        put(fresh, file);
    } catch (error) {
        // Not one more copy at each start
        if (kept && fs.readFileSync(kept).equals(fs.readFileSync(file))) fs.rmSync(kept);
        removeWithSideFiles(fresh);
        throw error;
    }
    if (moved) writeNote(source, file, false);
    // It is here again
    fs.rmSync(noteOf(file), { force: true });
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

/** Whether the database in use up to now can be at `file`: made by the agent, and up to date. */
const isLive = (file, isCurrent) => fs.existsSync(file) && withDatabase(file, (db) => kindOf(db, file) === 'agent' && isCurrent(db));

/** Where the notes lead to from `file`, which is `file` itself without one. */
function follow(file, isCurrent) {
    const seen = [real(file)];
    for (let note = readNote(file); note; note = readNote(note.to)) {
        // The move did not get that far
        if (note.pending && !isLive(note.to, isCurrent)) break;
        // Back where it was, but the note there was not deleted any more
        if (note.to === seen[0]) return note.to;
        if (seen.includes(note.to)) break;
        seen.push(note.to);
    }
    return seen.at(-1);
}

const chooseOne = (files) => `Set DB_PATH to the one to use. If that is not enough, rename the other${files.length > 2 ? 's' : ''}, and delete the .moved file next to the one to use, if there is one.`;

/** The current database, if it is not at `file` but where it was before the paths were changed. */
function findCurrent(file, kind, isCurrent) {
    const places = [file, ...oldFiles(file), ...otherThan(file, CURRENT_FILES)];
    const ends = new Map(places.map((place) => [place, follow(place, isCurrent)]));
    const live = [];
    const broken = [];
    for (const end of new Set(ends.values())) {
        try {
            if (end !== real(file) && isLive(end, isCurrent)) live.push(end);
        } catch (error) {
            broken.push([end, error]);
        }
    }
    if (live.length > 1 || (live.length && kind === 'agent')) {
        const all = kind === 'agent' ? [file, ...live] : live;
        throw new Error(`there is more than one database: ${all.join(' and ')}. ${chooseOne(all)}`);
    }
    for (const [end, error] of live.length ? broken : []) warn(`${end} cannot be used, and is not needed: ${error.message}`);
    if (live.length) return live[0];

    // One of 2.0 was put there on purpose
    if (kind === 'agent' && ends.get(file) === real(file)) return null;
    const [gone] = [...ends].filter(([place, end]) => end !== real(place));
    if (gone) {
        throw new Error(`the database was moved from ${gone[0]} to ${gone[1]}, but there is no current one there. Put it back, or set DB_PATH to where it is now. `
            + `To go on with the older one at ${gone[0]}, or with a new one if that is gone too, delete ${noteOf(gone[0])}.`);
    }
    // It may be the current one
    const lost = broken.find(([end]) => CURRENT_FILES.map(real).includes(end));
    if (lost) throw lost[1];
    return null;
}

/** The database of an older version to use. One that 2.0 would have used stops the start if it is broken. */
function findOld(file) {
    let chosen = null;
    for (const old of oldFiles(file)) {
        try {
            if (!inspect(old)) continue;
        } catch (error) {
            if (!chosen) throw error;
            warn(`${old} cannot be used, and is not needed: ${error.message}`);
            continue;
        }
        if (chosen) warn(`there is more than one old database. ${chosen} is used, and not ${old}.`);
        chosen ??= old;
    }
    return chosen;
}

/** Throws if the database at `file` was moved elsewhere, and is not the current one any more. */
function assertNotMoved(file, isCurrent) {
    const end = follow(file, isCurrent);
    if (end === real(file)) return;
    throw new Error(`the database ${file} was moved to ${end}, so it is not the current one. To use ${end}${fs.existsSync(end) ? '' : ', which is not there now'}, set DB_PATH to it. `
        + `To go on with ${file} as it was then, delete ${noteOf(file)}.`);
}

/**
 * Makes sure there is an up to date database at `file`.
 * @param {(db) => boolean} isCurrent  whether one made by the agent needs no migration
 */
function prepare(file, { isCurrent, migrate }) {
    // SQLite would apply it to the new database, or delete it
    const orphan = orphanOf(file);
    if (orphan) throw new Error(`${orphan} is there without ${file}, which it belongs to. Put that back, or delete ${orphan} to do without it.`);
    if (fs.existsSync(file) && withDatabase(file, isCurrent)) {
        assertNotMoved(file, isCurrent);
        return warnOfLaterUse(file);
    }

    const kind = inspect(file);
    // The agent's own data is newer than what upstream left there before the agent came
    const old = findCurrent(file, kind, isCurrent) ?? (kind === 'agent' ? null : findOld(file));
    const kept = build(file, old ?? (kind && file), Boolean(kind), migrate);
    if (old) console.log(`The database was moved from ${old} to ${file}. The old file is kept, and no longer used.`);
    if (kept && kind === 'upstream') {
        warn(old
            ? `${file} held a database of a full Dockwatch. The agent's own took its place. The other one was kept as ${kept}.`
            : `${file} was made by a full Dockwatch. The agent uses its settings and schedules from now on, with its own API key. A copy from before was kept as ${kept}.`);
    } else if (kept) {
        console.log(`The database ${file} was upgraded. A copy from before was kept as ${kept}.`);
    }
}

/** After going back to 2.0, which writes to the old file, and then coming here again. */
function warnOfLaterUse(file) {
    const { at } = withDatabase(file, (db) => db.prepare("SELECT CAST(strftime('%s', MAX(applied_at)) AS INTEGER) AS at FROM migrations").get());
    for (const old of oldFiles(file)) {
        // As it was when it was moved, perhaps not to here but to where this one comes from
        const known = Math.max(at, readNote(old)?.changed ?? 0);
        if (!fs.existsSync(old) || lastChange(old) <= known) continue;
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
