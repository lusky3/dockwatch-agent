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

/** Where a link leads to, also if nothing is there. A rename would replace the link, and SQLite keeps its side files there. */
function followLinks(file) {
    try {
        return fs.realpathSync(file);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const link = fs.lstatSync(file, { throwIfNoEntry: false });
        return link?.isSymbolicLink() ? followLinks(path.resolve(path.dirname(file), fs.readlinkSync(file))) : file;
    }
}

/** Gives `file` the owner and permissions of what it replaces. Only root can give files away. */
function keepAccess(file, { uid, gid, mode }) {
    if (process.getuid?.() === 0) {
        try {
            fs.chownSync(file, uid, gid);
        } catch {
            // Not on every file system
        }
    }
    // After the owner, and not left to the umask
    fs.chmodSync(file, mode & 0o777);
}

/** Whether the file cannot be replaced, as when it is a mount itself or its directory is read-only. */
const cannotReplace = (error) => ['EBUSY', 'EXDEV', 'EACCES', 'EPERM', 'EROFS'].includes(error.code);

/** The file is never seen, or left behind, with only a part of `text`. */
function replaceFile(fp, text) {
    const old = fs.statSync(fp, { throwIfNoEntry: false });
    const file = followLinks(fp);
    const partial = `${file}.new`;
    try {
        fs.rmSync(partial, { force: true });
        const fd = fs.openSync(partial, 'wx', old ? 0o600 : 0o666);
        try {
            fs.writeFileSync(fd, text, 'utf8');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        if (old) keepAccess(partial, old);
        fs.renameSync(partial, file);
    } catch (error) {
        fs.rmSync(partial, { force: true });
        if (!old || !cannotReplace(error)) throw error;
        fs.writeFileSync(file, text, 'utf8');
    }
}

/** Makes a rename or removal last through a power cut. Not every file system can, which is no reason to refuse updates. */
function flushDirectory(dir) {
    let fd;
    try {
        fd = fs.openSync(dir, 'r');
        fs.fsyncSync(fd);
    } catch {
        // The file itself has been flushed
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

/** Writes one of the agent's own records in CONFIG_DIR, for its eyes only, or removes it when it is null. The file is never half written. */
function writeRecord(file, record) {
    if (!record) {
        fs.rmSync(file, { force: true });
        return flushDirectory(CONFIG_DIR);
    }
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const fd = fs.openSync(`${file}.tmp`, 'w', 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(`${file}.tmp`, file);
    flushDirectory(CONFIG_DIR);
}

/**
 * Up to 2.0 the file had the endpoint's name. If upstream's file is there too, the
 * one written last counts. The old one stays, for going back to 2.0.
 */
function adoptOldFile(name) {
    const fp = filePath(name);
    const old = path.join(CONFIG_DIR, `${name}.json`);
    if (!fs.existsSync(old)) return;
    if (!fs.existsSync(fp) || fs.statSync(old).mtimeMs > fs.statSync(fp).mtimeMs) replaceFile(fp, fs.readFileSync(old, 'utf8'));
}

/** [] for a missing or unreadable file, as upstream's getFile() creates it. */
function readJsonFile(name) {
    ensureDir();
    const fp = filePath(name);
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
    replaceFile(filePath(name), text);
}

function upgradeCommands() {
    const fp = filePath('commands');
    if (!fs.existsSync(fp)) return;
    const text = fs.readFileSync(fp, 'utf8');
    try {
        JSON.parse(text);
    } catch (error) {
        console.warn(`WARNING: ${fp} cannot be read (${error.message}). No scheduled command runs until it is repaired, or saved again from Dockwatch.`);
        return;
    }
    const commands = numberServers(text);
    if (commands) writeJsonFile('commands', commands);
}

/** Brings files that an older version left up to date, at the start. Goes on without what fails. */
function upgradeFiles() {
    for (const [name, upgrade] of [['dependency', () => adoptOldFile('dependency')], ['commands', upgradeCommands]]) {
        try {
            upgrade();
        } catch (error) {
            console.warn(`WARNING: the ${name} file of an earlier version could not be upgraded: ${error.message}`);
        }
    }
}

module.exports = { readJsonFile, writeJsonFile, upgradeFiles, replaceFile, writeRecord, followLinks, keepAccess, fileName, FILES, CONFIG_DIR };
