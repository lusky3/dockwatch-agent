// Port of upstream's runBackup(): copies the database and the stored files to
// backups/YYYYMMDD/HHmmss_<type>, readable by the owner only. The database is
// there twice: as the agent's own file, and as the .sql files that Restore in a
// full Dockwatch takes.
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const getDb = require('../utils/database');
const { byteConversion } = require('../utils/containerStats');
const { CONFIG_DIR, FILES, fileName } = require('../utils/fileStore');
const { dumpTables } = require('../utils/upstreamDump');

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const COPY_TIMEOUT_MS = 10 * 60_000;

const pad = (value) => String(value).padStart(2, '0');
const stamp = (parts) => parts.map(pad).join('');

/** backupRuntime() */
function runtime(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const automaticExists = (dateDir) => fs.existsSync(dateDir)
    && fs.readdirSync(dateDir).some((name) => /^\d{6}_automatic(-\d+)?$/.test(name));

function ownerOnlyDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // It may have been there already
    fs.chmodSync(dir, DIR_MODE);
}

/** Writes the .sql files, from the copy so that both have the same contents. */
function writeSql(copy, dir, log) {
    const db = new Database(copy, { readonly: true, fileMustExist: true });
    try {
        for (const [table, sql] of Object.entries(dumpTables(db, log))) fs.writeFileSync(path.join(dir, `${table}.sql`), sql);
    } finally {
        db.close();
    }
}

/** Writes the backup into `dir` and returns its size in bytes. */
async function copyInto(dir, log) {
    const copy = path.join(dir, 'dockwatch.db');
    const deadline = performance.now() + COPY_TIMEOUT_MS;
    // Called after every 100 pages. While another process has the database locked, SQLite tries again for ever.
    const progress = () => { if (performance.now() > deadline) throw new Error('the copy of the database took too long'); };
    await getDb().backup(copy, { progress });
    writeSql(copy, dir, log);
    for (const name of FILES.map(fileName)) {
        const source = path.join(CONFIG_DIR, name);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, name));
    }
    let size = 0;
    for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        fs.chmodSync(file, FILE_MODE);
        size += fs.statSync(file).size;
    }
    return size;
}

/** `name`, numbered if there is one from the same second. */
function freeName(dateDir, name) {
    let free = name;
    for (let n = 2; fs.existsSync(path.join(dateDir, free)); n += 1) free = `${name}-${n}`;
    return free;
}

/** Built under a name nothing counts as a backup, and renamed once complete. */
async function write(dateDir, name, log) {
    ownerOnlyDir(path.dirname(dateDir));
    ownerOnlyDir(dateDir);
    const partial = fs.mkdtempSync(path.join(dateDir, '.partial-'));
    try {
        const size = await copyInto(partial, log);
        const used = freeName(dateDir, name);
        fs.renameSync(partial, path.join(dateDir, used));
        return { size, used };
    } catch (error) {
        fs.rmSync(partial, { recursive: true, force: true });
        throw error;
    }
}

async function run({ now, log, manual }, type = manual ? 'manual' : 'automatic') {
    const date = `${now.getFullYear()}${stamp([now.getMonth() + 1, now.getDate()])}`;
    const dateDir = path.join(CONFIG_DIR, 'backups', date);
    const name = `${stamp([now.getHours(), now.getMinutes(), now.getSeconds()])}_${type}`;
    const started = Date.now();
    let status = 'success';
    let size = 0;
    try {
        if (type === 'automatic' && automaticExists(dateDir)) {
            log('an automatic backup already exists for today');
            return { notifications: [] };
        }
        const written = await write(dateDir, name, log);
        size = written.size;
        log(`result=success path=backups/${date}/${written.used}`);
    } catch (error) {
        status = 'failed';
        log(`result=failed: ${error.message}`);
    }
    const payload = {
        event: 'backup',
        type,
        status,
        runtime: runtime(Date.now() - started),
        size: size ? byteConversion(size) : '',
    };
    return { notifications: [{ trigger: 'backup', payload }] };
}

module.exports = { run };
