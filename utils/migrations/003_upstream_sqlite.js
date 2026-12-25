// Moves the data into the tables upstream Dockwatch had when it used SQLite. A
// full Dockwatch that finds them in /config/database/dockwatch.db imports them
// into its own database (its migration 023), by these table and column names.
const { fixRows } = require('../limits');
const { PLATFORMS, TRIGGERS, SETTINGS } = require('./002_upstream_schema');

// Upstream's last migration for SQLite. It runs those after it on what it imports.
const SQLITE_MIGRATION = '022';

const SCHEMA = `
    CREATE TABLE settings (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, value TEXT NOT NULL);
    CREATE TABLE container_settings (
        id INTEGER PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        updates INTEGER NOT NULL DEFAULT 0,
        frequency TEXT NOT NULL DEFAULT '',
        restartUnhealthy INTEGER NOT NULL DEFAULT 0,
        disableNotifications INTEGER NOT NULL DEFAULT 0,
        shutdownDelay INTEGER NOT NULL DEFAULT 0,
        shutdownDelaySeconds INTEGER NOT NULL DEFAULT 0,
        minAge INTEGER NOT NULL DEFAULT 0,
        autoRestart INTEGER NOT NULL DEFAULT 0,
        autoRestartFrequency TEXT NOT NULL DEFAULT '0 2 * * *',
        containerGui TEXT NULL,
        lastUpdateCronTime INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE container_groups (id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
    CREATE TABLE container_group_link (
        id INTEGER PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES container_groups(id) ON DELETE CASCADE,
        container_id INTEGER NOT NULL REFERENCES container_settings(id) ON DELETE CASCADE,
        UNIQUE (group_id, container_id)
    );
    CREATE TABLE notification_platform (id INTEGER PRIMARY KEY, platform TEXT NOT NULL UNIQUE, parameters TEXT NOT NULL);
    CREATE TABLE notification_trigger (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, label TEXT NOT NULL, description TEXT NOT NULL, event TEXT NOT NULL);
    CREATE TABLE notification_link (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        platform_id INTEGER NOT NULL,
        platform_parameters TEXT NOT NULL,
        trigger_ids TEXT NOT NULL
    );
    CREATE TABLE servers (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, apikey TEXT NOT NULL);
`;

/** The new tables, parents first, with the table and columns of version 2.0 that go into each. */
const FROM_AGENT = {
    settings: ['settings', { key: 'name' }],
    container_settings: ['containers', {}],
    container_groups: ['groups_', {}],
    container_group_link: ['group_container_links', {}],
    notification_platform: ['notification_platforms', {}],
    notification_trigger: ['notification_triggers', {}],
    notification_link: ['notification_links', { platform: 'platform_id' }],
    servers: ['servers', {}],
};
const TABLES = Object.keys(FROM_AGENT);

const FROM_UPSTREAM = Object.fromEntries(TABLES.map((table) => [table, [table, {}]]));
// Spelled this way until upstream's migration 017
FROM_UPSTREAM.container_settings = ['container_settings', { minage: 'minAge' }];

const OLD_SETTINGS = { trivyEnabled: 'securityEnabled', trivyScanHour: 'securityScanHour', trivyScanLength: 'securityScanLength' };

const warn = (message) => console.warn(`[database] ${message}`);

const renamed = (row, names) => Object.fromEntries(Object.entries(row).map(([key, value]) => [names[key] ?? key, value]));

function insertRows(db, table, rows) {
    const known = db.pragma(`table_info(${table})`).map((column) => column.name);
    for (const row of rows) {
        const columns = known.filter((column) => row[column] !== undefined);
        db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(columns.map((column) => row[column]));
    }
    const { count } = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
    if (count !== rows.length) throw new Error(`${table} has ${count} rows after the move, not ${rows.length}`);
}

/** Reads the tables named in `from`, replaces them with the new ones and puts the rows back. */
function rebuild(db, from, adjust = (data) => data) {
    const data = {};
    for (const [table, [source, names]] of Object.entries(from)) {
        data[table] = db.prepare(`SELECT * FROM ${source} ORDER BY rowid`).all().map((row) => renamed(row, names));
    }
    // Children first, or the rows of these would go with their parents
    for (const [source] of Object.values(from).reverse()) db.exec(`DROP TABLE ${source}`);
    db.exec(SCHEMA);
    for (const [table, rows] of Object.entries(adjust(data))) insertRows(db, table, fixRows(table, rows, warn));
    db.prepare("INSERT INTO settings (name, value) VALUES ('migration', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(SQLITE_MIGRATION);
}

/** Runs inside the caller's transaction. */
const up = (db) => rebuild(db, FROM_AGENT);

/** What later migrations of upstream add to a database, and links that lead nowhere taken out. */
function completeUpstream(data) {
    const missing = (rows, key, value) => !rows.some((row) => row[key] === value);

    for (const row of data.settings) {
        const name = OLD_SETTINGS[row.name];
        if (name && missing(data.settings, 'name', name)) row.name = name;
    }
    for (const [name, value] of Object.entries(SETTINGS)) {
        if (missing(data.settings, 'name', name)) data.settings.push({ name, value });
    }
    for (const [id, platform, parameters] of PLATFORMS) {
        const row = data.notification_platform.find((candidate) => candidate.id === id);
        if (row) row.parameters = JSON.stringify(parameters);
        else data.notification_platform.push({ id, platform, parameters: JSON.stringify(parameters) });
    }
    for (const [name, label, description, event] of TRIGGERS) {
        if (missing(data.notification_trigger, 'name', name)) data.notification_trigger.push({ name, label, description, event });
    }
    // Server 1 is the node itself
    if (missing(data.servers, 'id', 1)) data.servers.unshift({ id: 1, name: 'Dockwatch', url: `http://localhost:${process.env.PORT || 9999}`, apikey: '' });

    const seen = new Set();
    data.container_group_link = data.container_group_link.filter(({ group_id: group, container_id: container }) => {
        const key = `${group}/${container}`;
        if (seen.has(key) || missing(data.container_groups, 'id', group) || missing(data.container_settings, 'id', container)) return false;
        return seen.add(key);
    });
    return data;
}

/** Takes over a database that upstream Dockwatch made. Runs inside the caller's transaction. */
const adopt = (db) => rebuild(db, FROM_UPSTREAM, completeUpstream);

module.exports = { name: '003_upstream_sqlite', up, adopt, TABLES };
