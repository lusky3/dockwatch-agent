const Database = require('better-sqlite3');
const path = require('node:path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'config', 'dockwatch.db');

let _db = null;

function getDb() {
    if (!_db) {
        const fs = require('node:fs');
        const dir = path.dirname(DB_PATH);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const db = new Database(DB_PATH);
        db.pragma('journal_mode = WAL');
        db.pragma('foreign_keys = ON');
        try {
            runMigrations(db);
        } catch (error) {
            // Never keep a half set up handle: the next call must try again
            db.close();
            throw error;
        }
        _db = db;
    }
    return _db;
}

// The 1.x schema, which later migrations build on
function createInitialSchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT
        );

        CREATE TABLE IF NOT EXISTS containers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hash TEXT NOT NULL UNIQUE,
            updates INTEGER DEFAULT 0,
            frequency TEXT DEFAULT '',
            restartUnhealthy INTEGER DEFAULT 0,
            disableNotifications INTEGER DEFAULT 0,
            shutdownDelay INTEGER DEFAULT 0,
            shutdownDelaySeconds INTEGER DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS groups_ (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS group_container_links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL,
            container_id INTEGER NOT NULL,
            FOREIGN KEY (group_id) REFERENCES groups_(id) ON DELETE CASCADE,
            FOREIGN KEY (container_id) REFERENCES containers(id) ON DELETE CASCADE,
            UNIQUE(group_id, container_id)
        );

        CREATE TABLE IF NOT EXISTS notification_platforms (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            type TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notification_triggers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            enabled INTEGER DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS notification_links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            platform_id INTEGER NOT NULL,
            trigger_ids TEXT NOT NULL DEFAULT '[]',
            platform_parameters TEXT NOT NULL DEFAULT '{}',
            sender_name TEXT NOT NULL DEFAULT '',
            FOREIGN KEY (platform_id) REFERENCES notification_platforms(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS servers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            host TEXT NOT NULL,
            api_key TEXT NOT NULL
        );
    `);
}

const MIGRATIONS = [
    { name: '001_initial_schema', up: createInitialSchema },
    require('./migrations/002_upstream_schema'),
];

function runMigrations(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS migrations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            applied_at TEXT DEFAULT (datetime('now'))
        );
    `);
    const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?');
    const record = db.prepare('INSERT INTO migrations (name) VALUES (?)');
    // One transaction: a failed upgrade leaves the database as it was
    db.transaction(() => {
        for (const migration of MIGRATIONS) {
            if (applied.get(migration.name)) continue;
            migration.up(db);
            record.run(migration.name);
        }
        db.prepare('UPDATE servers SET apikey = ? WHERE id = 1').run(process.env.DOCKWATCH_API_KEY || 'dockwatch');
    })();
}

// For testing
getDb._setInstance = (instance) => { _db = instance; };
getDb._close = () => { if (_db) { _db.close(); _db = null; } };

module.exports = getDb;
