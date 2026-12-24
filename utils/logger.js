const fs = require('node:fs');
const path = require('node:path');

const LOG_DIR = process.env.LOG_PATH || path.join(__dirname, '..', 'config', 'logs');

function ensureDir() {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
}

function safeName(name) {
    const base = path.basename(String(name)).replaceAll(/[^a-zA-Z0-9_-]/g, '');
    if (!base) throw Object.assign(new Error('Invalid name'), { status: 400 });
    return base;
}

const badName = () => Object.assign(new Error('Invalid name'), { status: 400 });

// `name`, `name.log` or `group/name.log`, as upstream names logs
function getLogPath(name) {
    const parts = String(name).replace(/\.log$/, '').split('/');
    if (parts.length > 2) throw badName();
    const resolved = path.resolve(LOG_DIR, `${path.join(...parts.map(safeName))}.log`);
    if (!resolved.startsWith(path.resolve(LOG_DIR) + path.sep)) throw badName();
    return resolved;
}

function readLog(name) {
    ensureDir();
    const fp = getLogPath(name);
    if (!fs.existsSync(fp)) return '';
    return fs.readFileSync(fp, 'utf8');
}

const logExists = (name) => fs.existsSync(getLogPath(name));

/** Returns the path, whether or not the file was there. */
function deleteLog(name) {
    const fp = getLogPath(name);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return fp;
}

const logsIn = (dir, filter = () => true) => (fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.log') && filter(f)).map((f) => path.join(dir, f))
    : []);

/** Removes a group directory's logs and the top-level logs prefixed with its name. */
function purgeGroup(group) {
    ensureDir();
    const name = safeName(group);
    const files = [...logsIn(path.join(LOG_DIR, name)), ...logsIn(LOG_DIR, (f) => f.startsWith(name))];
    for (const file of files) fs.unlinkSync(file);
    return files;
}

function appendLog(name, message) {
    const fp = getLogPath(name);
    // Also makes the directory of a grouped log
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.appendFileSync(fp, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
}

module.exports = { readLog, logExists, deleteLog, purgeGroup, appendLog };
