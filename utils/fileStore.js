const fs = require('node:fs');
const path = require('node:path');

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(__dirname, '..', 'config');

const FILES = ['health', 'commands', 'dependency', 'metrics', 'pull', 'sse', 'state', 'stats'];

// Upstream's name for the file where it is not that of the endpoint
const FILE_NAMES = { dependency: 'dependencies' };
const fileName = (name) => `${FILE_NAMES[name] ?? path.basename(name)}.json`;

function ensureDir() {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function filePath(name) {
    if (!FILES.includes(name)) throw new Error('Invalid file name');
    const fp = path.join(CONFIG_DIR, fileName(name));
    const resolved = path.resolve(fp);
    if (!resolved.startsWith(path.resolve(CONFIG_DIR))) throw new Error('Invalid path');
    return resolved;
}

/**
 * Up to 2.0 the file had the endpoint's name. Moved, so that it is read once;
 * if upstream's file is there too, the one written last counts.
 */
function adoptOldFile(name, fp) {
    const old = path.join(CONFIG_DIR, `${name}.json`);
    if (old === fp || !fs.existsSync(old)) return;
    if (!fs.existsSync(fp) || fs.statSync(old).mtimeMs > fs.statSync(fp).mtimeMs) fs.renameSync(old, fp);
}

/** [] for a missing or unreadable file, as upstream's getFile() creates it. */
function readJsonFile(name) {
    ensureDir();
    const fp = filePath(name);
    adoptOldFile(name, fp);
    if (!fs.existsSync(fp)) return [];
    try {
        return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
        return [];
    }
}

/**
 * The commands with their server as a number, or null if there is nothing to
 * change. Upstream runs none whose server is '1' instead of 1.
 */
function numberServers(contents) {
    let file = contents;
    if (typeof contents === 'string') {
        try {
            file = JSON.parse(contents);
        } catch {
            return null;
        }
    }
    const numeric = (entry) => typeof entry?.servers === 'string' && /^\d+$/.test(entry.servers);
    if (!file || typeof file !== 'object' || !Object.values(file).some(numeric)) return null;
    const entries = Object.entries(file).map(([id, entry]) => [id, numeric(entry) ? { ...entry, servers: Number(entry.servers) } : entry]);
    return Array.isArray(file) ? entries.map(([, entry]) => entry) : Object.fromEntries(entries);
}

// The primary sends some files already encoded, so strings are written as they are
function writeJsonFile(name, contents) {
    ensureDir();
    if (name === 'commands') contents = numberServers(contents) ?? contents;
    const text = typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2);
    fs.writeFileSync(filePath(name), text, 'utf8');
}

/** Brings files that an older version left up to date. */
function upgradeFiles() {
    readJsonFile('dependency');
    const commands = numberServers(readJsonFile('commands'));
    if (commands) writeJsonFile('commands', commands);
}

module.exports = { readJsonFile, writeJsonFile, upgradeFiles, fileName, FILES, CONFIG_DIR };
