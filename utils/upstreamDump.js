// The database as the .sql files that upstream Dockwatch's own backups consist of,
// one for each table. Its Restore drops every table and then runs these.
const { fixRows } = require('./limits');
const { TABLES } = require('./migrations/003_upstream_sqlite');

// Upstream's migration that leaves its MySQL tables as below. It runs later ones after a restore.
const MIGRATION = '031';

const table = (...lines) => `(\n  ${lines.join(',\n  ')}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
const ID = '`id` int(11) NOT NULL AUTO_INCREMENT';
const PRIMARY = 'PRIMARY KEY (`id`)';

// From upstream's migrations 023 to 031
const SCHEMA = {
    settings: table(ID, '`name` varchar(150) NOT NULL', '`value` text NOT NULL', PRIMARY, 'UNIQUE KEY `name` (`name`)'),
    container_settings: table(ID,
        '`hash` varchar(100) NOT NULL',
        '`updates` smallint(6) NOT NULL',
        '`frequency` varchar(25) NOT NULL',
        '`restartUnhealthy` smallint(6) NOT NULL',
        '`disableNotifications` smallint(6) NOT NULL',
        '`shutdownDelay` smallint(6) NOT NULL',
        '`shutdownDelaySeconds` smallint(6) NOT NULL',
        '`minAge` smallint(6) NOT NULL DEFAULT 0',
        '`autoRestart` smallint(6) NOT NULL DEFAULT 0',
        "`autoRestartFrequency` varchar(100) NOT NULL DEFAULT '0 2 * * *'",
        '`containerGui` text DEFAULT NULL',
        '`lastUpdateCronTime` int(11) NOT NULL DEFAULT 0',
        PRIMARY, 'UNIQUE KEY `hash` (`hash`)'),
    container_groups: table(ID, '`hash` varchar(100) NOT NULL', '`name` varchar(150) NOT NULL', PRIMARY, 'UNIQUE KEY `hash` (`hash`)'),
    container_group_link: table(ID, '`group_id` int(11) NOT NULL', '`container_id` int(11) NOT NULL', PRIMARY,
        'UNIQUE KEY `group_id` (`group_id`,`container_id`)'),
    notification_platform: table(ID, '`platform` varchar(100) NOT NULL', '`parameters` text NOT NULL', PRIMARY, 'UNIQUE KEY `platform` (`platform`)'),
    notification_trigger: table(ID, '`name` varchar(150) NOT NULL', '`label` varchar(150) NOT NULL', '`description` text NOT NULL',
        '`event` varchar(100) NOT NULL', PRIMARY, 'UNIQUE KEY `name` (`name`)'),
    notification_link: table(ID, '`name` varchar(150) NOT NULL', '`platform` smallint(6) NOT NULL', '`platform_parameters` text NOT NULL',
        '`trigger_ids` text NOT NULL', PRIMARY, 'UNIQUE KEY `name` (`name`)'),
    servers: table(ID, '`name` varchar(150) NOT NULL', '`url` text NOT NULL', '`apikey` varchar(255) NOT NULL', PRIMARY, 'UNIQUE KEY `name` (`name`)'),
    // The agent has nothing for these
    users: table(ID, '`username` varchar(150) NOT NULL', '`password` varchar(255) NOT NULL', '`active` tinyint(1) NOT NULL DEFAULT 1',
        '`created_at` int(11) NOT NULL DEFAULT 0', PRIMARY, 'UNIQUE KEY `username` (`username`)'),
    intrusion_history: table(ID,
        '`type` varchar(50) NOT NULL',
        '`created_at` int(11) NOT NULL',
        "`ip` varchar(45) NOT NULL DEFAULT ''",
        "`method` varchar(10) NOT NULL DEFAULT ''",
        '`uri` text NOT NULL',
        '`referrer` text NOT NULL',
        '`user_agent` text NOT NULL',
        "`username` varchar(150) NOT NULL DEFAULT ''",
        '`apikey` text NOT NULL',
        "`container` varchar(255) NOT NULL DEFAULT ''",
        '`token` text NOT NULL',
        '`details` text NOT NULL',
        PRIMARY, 'KEY `type` (`type`)'),
    security_scans: table(ID, '`image_name` varchar(500) NOT NULL', '`image_hash` varchar(100) NOT NULL', '`scan_file` varchar(500) NOT NULL',
        '`created_at` int(11) NOT NULL', PRIMARY, 'KEY `image_name` (`image_name`)', 'KEY `created_at` (`created_at`)'),
    version: table(ID, '`version` varchar(50) NOT NULL', '`branch` varchar(50) NOT NULL', '`image_hash` varchar(100) NOT NULL',
        '`updated_at` int(11) NOT NULL', PRIMARY),
};

// The names that changed when upstream moved to MySQL
const RENAMED = { notification_link: { platform_id: 'platform' } };

const ESCAPES = { '\0': '\\0', '\n': '\\n', '\r': '\\r', '\u001a': '\\Z', '\\': '\\\\', "'": "\\'", '"': '\\"' };
// eslint-disable-next-line no-control-regex
const quote = (value) => (value === null ? 'NULL' : `'${String(value).replaceAll(/[\0\n\r\u001a\\'"]/g, (character) => ESCAPES[character])}'`);

function insert(name, row) {
    const columns = Object.keys(row).map((column) => `\`${RENAMED[name]?.[column] ?? column}\``);
    return `INSERT INTO \`${name}\` (${columns.join(', ')}) VALUES (${Object.values(row).map(quote).join(',')});\n`;
}

function rowsOf(db, name, warn) {
    if (!TABLES.includes(name)) return [];
    const rows = fixRows(name, db.prepare(`SELECT * FROM ${name} ORDER BY id`).all(), warn);
    return name === 'settings' ? rows.map((row) => (row.name === 'migration' ? { ...row, value: MIGRATION } : row)) : rows;
}

/**
 * The contents of the files by table name.
 * @param {(message) => void} warn  told of what is in the database but cannot be in upstream's
 */
function dumpTables(db, warn) {
    return Object.fromEntries(Object.entries(SCHEMA).map(([name, schema]) => [name,
        `SET NAMES utf8mb4;\nDROP TABLE IF EXISTS \`${name}\`;\nCREATE TABLE \`${name}\` ${schema};\n${rowsOf(db, name, warn).map((row) => insert(name, row)).join('')}`]));
}

module.exports = { dumpTables, MIGRATION };
