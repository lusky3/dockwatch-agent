const Database = require('better-sqlite3');
const { databasePath, prepare, warnOfFullDockwatch } = require('./databaseFile');
const { fixRows } = require('./limits');
const upstreamSqlite = require('./migrations/003_upstream_sqlite');

const MIGRATIONS = [
    require('./migrations/001_initial_schema'),
    require('./migrations/002_upstream_schema'),
    upstreamSqlite,
];

const DB_PATH = databasePath();

let _db = null;

function getDb() {
    if (!_db) {
        prepare(DB_PATH, { isCurrent, migrate });
        warnOfFullDockwatch(DB_PATH);
        const db = new Database(DB_PATH, { fileMustExist: true });
        try {
            // Not WAL: the data is then in this one file whenever nothing is being written
            db.pragma('journal_mode = DELETE');
            db.pragma('foreign_keys = ON');
            refresh(db);
        } catch (error) {
            // Never keep a half set up handle: the next call must try again
            db.close();
            throw error;
        }
        _db = db;
    }
    return _db;
}

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

function isCurrent(db) {
    if (!hasTable(db, 'migrations')) return false;
    const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?');
    return MIGRATIONS.every(({ name }) => applied.get(name));
}

/** @param {string} kind  who made the database: 'new', 'agent' or 'upstream' */
function migrate(db, kind) {
    db.pragma('foreign_keys = ON');
    // One transaction: a failed upgrade leaves the database as it was
    db.transaction(() => {
        db.exec(`
            CREATE TABLE IF NOT EXISTS migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                applied_at TEXT DEFAULT (datetime('now'))
            );
        `);
        if (kind === 'upstream') upstreamSqlite.adopt(db);
        const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?');
        const record = db.prepare('INSERT INTO migrations (name) VALUES (?)');
        for (const migration of MIGRATIONS) {
            if (applied.get(migration.name)) continue;
            if (kind !== 'upstream') migration.up(db);
            record.run(migration.name);
        }
    })();
}

/** On every start: the key from the environment, and nothing upstream could not import. */
function refresh(db) {
    db.transaction(() => {
        db.prepare('UPDATE servers SET apikey = ? WHERE id = 1').run(process.env.DOCKWATCH_API_KEY || 'dockwatch');
        for (const table of upstreamSqlite.TABLES) {
            const rows = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
            fixRows(table, rows, (message) => console.warn(`[database] ${message}`)).forEach((row, i) => {
                const changed = Object.keys(row).filter((column) => row[column] !== rows[i][column]);
                if (changed.length) db.prepare(`UPDATE ${table} SET ${changed.map((column) => `${column} = @${column}`).join(', ')} WHERE id = @id`).run(row);
            });
        }
    })();
}

// For testing
getDb._setInstance = (instance) => { _db = instance; };
getDb._close = () => { if (_db) { _db.close(); _db = null; } };

module.exports = getDb;
