// Port of upstream's runBackup(): copies the database and the stored files to
// backups/YYYYMMDD/HHmmss_<type>, readable by the owner only.
const fs = require('node:fs');
const path = require('node:path');
const getDb = require('../utils/database');
const { byteConversion } = require('../utils/containerStats');
const { CONFIG_DIR, FILES } = require('../utils/fileStore');

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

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

/** Writes the backup into `dir` and returns its size in bytes. */
async function copyInto(dir) {
    await getDb().backup(path.join(dir, 'dockwatch.db'));
    for (const name of FILES) {
        const source = path.join(CONFIG_DIR, `${name}.json`);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, `${name}.json`));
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
async function write(dateDir, name) {
    ownerOnlyDir(path.dirname(dateDir));
    ownerOnlyDir(dateDir);
    const partial = fs.mkdtempSync(path.join(dateDir, '.partial-'));
    try {
        const size = await copyInto(partial);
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
        const written = await write(dateDir, name);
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
