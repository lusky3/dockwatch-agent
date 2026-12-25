import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-'));
process.env.DOCKWATCH_API_KEY = 'agent-key';

/** A database as dockwatch-agent 1.x left it. */
function writeV1(file) {
    const db = new Database(file);
    db.exec(`
        CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT DEFAULT (datetime('now')));
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE containers (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE, updates INTEGER DEFAULT 0,
            frequency TEXT DEFAULT '', restartUnhealthy INTEGER DEFAULT 0, disableNotifications INTEGER DEFAULT 0,
            shutdownDelay INTEGER DEFAULT 0, shutdownDelaySeconds INTEGER DEFAULT 0);
        CREATE TABLE groups_ (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
        CREATE TABLE group_container_links (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id INTEGER NOT NULL, container_id INTEGER NOT NULL,
            FOREIGN KEY (group_id) REFERENCES groups_(id) ON DELETE CASCADE,
            FOREIGN KEY (container_id) REFERENCES containers(id) ON DELETE CASCADE, UNIQUE(group_id, container_id));
        CREATE TABLE notification_platforms (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL);
        CREATE TABLE notification_triggers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, enabled INTEGER DEFAULT 1);
        CREATE TABLE notification_links (id INTEGER PRIMARY KEY AUTOINCREMENT, platform_id INTEGER NOT NULL,
            trigger_ids TEXT NOT NULL DEFAULT '[]', platform_parameters TEXT NOT NULL DEFAULT '{}', sender_name TEXT NOT NULL DEFAULT '',
            FOREIGN KEY (platform_id) REFERENCES notification_platforms(id) ON DELETE CASCADE);
        CREATE TABLE servers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, host TEXT NOT NULL, api_key TEXT NOT NULL);
        INSERT INTO migrations (name) VALUES ('001_initial_schema');
        INSERT INTO settings VALUES ('apiKey', 'old'), ('theme', 'dark'), ('updateCheckFrequency', 'x'), ('autoUpdate', '0'),
            ('notificationsEnabled', '1'), ('pruneImages', '0'), ('backupKeep', '30'), ('custom', 'kept');
        INSERT INTO containers (hash, updates, frequency, shutdownDelay, shutdownDelaySeconds) VALUES ('h1', 2, '0 1 * * *', 1, 45);
        INSERT INTO groups_ (name) VALUES ('media');
        INSERT INTO group_container_links (group_id, container_id) VALUES (1, 1);
        INSERT INTO notification_platforms (name, type) VALUES ('Discord', 'discord');
        INSERT INTO notification_triggers (name) VALUES ('Container Started');
        INSERT INTO notification_links (platform_id, trigger_ids, sender_name) VALUES (1, '[1]', 'bot');
        INSERT INTO servers (name, host, api_key) VALUES ('a', 'http://h', 'z');
    `);
    db.close();
}

let getDb;
function open(file) {
    getDb?._close();
    process.env.DB_PATH = file;
    delete require.cache[require.resolve('../../utils/database.js')];
    getDb = require('../../utils/database.js');
    return getDb();
}
afterAll(() => getDb?._close());

const rows = (db, table) => db.prepare(`SELECT * FROM ${table}`).all();
const settingsOf = (db) => Object.fromEntries(rows(db, 'settings').map((r) => [r.name, r.value]));
const dump = (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'migrations' ORDER BY name")
    .all().map(({ name }) => [name, rows(db, name)]));

const TRIGGERS = ['updated', 'updates', 'stateChange', 'added', 'removed', 'prune', 'cpuHigh', 'memHigh', 'health', 'security', 'intrusion', 'backup'];

describe('002_upstream_schema on a 1.x database', () => {
    const file = path.join(dir, 'v1.db');
    let db;
    writeV1(file);

    it('keeps containers, groups, group links and servers', () => {
        db = open(file);
        expect(rows(db, 'container_settings')[0]).toMatchObject({
            hash: 'h1', updates: 2, frequency: '0 1 * * *', shutdownDelaySeconds: 45,
            minAge: 0, autoRestart: 0, autoRestartFrequency: '0 2 * * *', lastUpdateCronTime: 0, containerGui: null,
        });
        expect(rows(db, 'container_groups')[0]).toMatchObject({ name: 'media', hash: md5('media') });
        expect(rows(db, 'container_group_link')).toHaveLength(1);
        const servers = rows(db, 'servers');
        expect(servers[0]).toMatchObject({ id: 1, name: 'Dockwatch', apikey: 'agent-key' });
        expect(servers[1]).toMatchObject({ id: 2, name: 'a', url: 'http://h', apikey: 'z' });
        expect(servers).toHaveLength(2);
    });

    it('replaces the v1 settings and keeps the rest', () => {
        const settings = settingsOf(db);
        for (const key of ['apiKey', 'theme', 'updateCheckFrequency', 'autoUpdate', 'notificationsEnabled', 'pruneImages']) {
            expect(settings).not.toHaveProperty(key);
        }
        expect(settings).toMatchObject({ custom: 'kept', backupKeep: '30', backupTime: '03:00', usageMetricsRetention: '0', migration: '022' });
    });

    it('moves the old notification tables aside', () => {
        expect(rows(db, 'legacy_notification_links')).toHaveLength(1);
        expect(rows(db, 'notification_link')).toEqual([]);
        expect(rows(db, 'notification_platform').map((p) => [p.id, p.platform])).toEqual([[1, 'Notifiarr'], [2, 'Telegram'], [3, 'Mattermost']]);
        expect(rows(db, 'notification_trigger').map((r) => r.name)).toEqual(TRIGGERS);
        expect(rows(db, 'notification_trigger')[0]).toMatchObject({ id: 1, label: 'Updated', event: 'updates' });
    });

    it('changes nothing when opened again', () => {
        const before = dump(db);
        db = open(file);
        expect(dump(db)).toEqual(before);
    });

    it('takes the key of server 1 from the environment on every start', () => {
        process.env.DOCKWATCH_API_KEY = 'rotated';
        db = open(file);
        expect(rows(db, 'servers')[0].apikey).toBe('rotated');
        process.env.DOCKWATCH_API_KEY = 'agent-key';
    });
});

describe('a new database', () => {
    it('has the upstream schema and no legacy rows', () => {
        const db = open(path.join(dir, 'new.db'));
        expect(rows(db, 'servers')).toHaveLength(1);
        expect(rows(db, 'notification_platform')).toHaveLength(3);
        expect(rows(db, 'notification_trigger')).toHaveLength(12);
        expect(rows(db, 'legacy_notification_links')).toEqual([]);
        expect(rows(db, 'legacy_notification_platforms')).toEqual([]);
        expect(settingsOf(db)).toMatchObject({ remoteServerTimeout: '20', updates: '2', updatesFrequency: '0 2 * * *', defaultTheme: 'darkly', autoPruneImages: '' });
    });
});
