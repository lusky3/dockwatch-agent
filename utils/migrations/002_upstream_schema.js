// Moves a 1.x database onto the names and columns upstream Dockwatch uses.
// Seed rows are upstream's after its migrations 001 to 031.
const crypto = require('node:crypto');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

const field = (label, description, required = true) =>
    ({ label, description, type: 'text', ...(required && { required: 'true' }) });

const PLATFORMS = [
    [1, 'Notifiarr', { apikey: field('API Key', 'The Notifiarr API key from your profile (integration specific or global)') }],
    [2, 'Telegram', {
        botToken: field('Bot token', 'The token for your bot (google: how to create a telegram bot via godfather)'),
        chatId: field('Chat id', 'The chat id for the channel where messages go, should start with -100 (google: gist nafiesl get-chat-id-for-a-channel)'),
    }],
    [3, 'Mattermost', {
        url: field('Webhook URL', 'The url in Mattermost after adding a webhook'),
        username: field('Username', 'Optional display name for incoming webhook messages in Mattermost (default: Notifiarr)', false),
    }],
];

const TRIGGERS = [
    ['updated', 'Updated', 'Send a notification when a container has had an update applied', 'updates'],
    ['updates', 'Updates', 'Send a notification when a container has an update available', 'updates'],
    ['stateChange', 'State change', 'Send a notification when a container has a state change (running -> down)', 'state'],
    ['added', 'Added', 'Send a notification when a container is added', 'state'],
    ['removed', 'Removed', 'Send a notification when a container is removed', 'state'],
    ['prune', 'Prune', 'Send a notification when an image or volume is pruned', 'prune'],
    ['cpuHigh', 'CPU usage', 'Send a notification when container CPU usage exceeds threshold (set in Settings)', 'usage'],
    ['memHigh', 'Memory usage', 'Send a notification when container memory usage exceeds threshold (set in Settings)', 'usage'],
    ['health', 'Health change', 'Send a notification when container becomes unhealthy', 'health'],
    ['security', 'Vulnerability found', 'Send a notification when a new vulnerability has been found or updated in a container image (enable Trivy in Settings)', 'security'],
    ['intrusion', 'Intrusion attempts', 'Send a notification when a suspicious access attempt is detected (failed login, invalid API key, CSRF failure, etc.)', 'intrusion'],
    ['backup', 'Backup', 'Sent when a database backup finishes', 'backup'],
];

// PHP stores false as ''
const SETTINGS = {
    serverName: '', maintenanceIP: '', maintenancePort: '9998', loginFailures: '6', loginTimeout: '60',
    updates: '2', updatesFrequency: '0 2 * * *', autoPruneImages: '', autoPruneVolumes: '', autoPruneNetworks: '',
    autoPruneHour: '12', cpuThreshold: '', cpuAmount: '', memThreshold: '', sseEnabled: '',
    cronLogLength: '1', notificationLogLength: '1', uiLogLength: '1', apiLogLength: '1', environment: '0',
    overrideBlacklist: '', externalLoading: '0', taskStatsDisabled: '0', taskStateDisabled: '0', taskPullsDisabled: '0',
    taskHousekeepingDisabled: '0', taskHealthDisabled: '0', taskPruneDisabled: '0', remoteServerTimeout: '20',
    stateCronTime: '5', currentPage: 'overview', telemetry: '1', overviewLayout: '1', defaultPage: 'overview',
    defaultTheme: 'darkly', defaultThemeMode: 'dark', usageMetricsRetention: '0', websocketPort: '9910',
    websocketUrl: '', containerGui: '1', taskCommandsDisabled: '0', securityScanner: '0', securitySnykAPIKey: '',
    securitySkipStopped: '1', logLevel: '0', loginWhitelist: '', securityEnabled: '0', securityScanHour: '12',
    securityScanLength: '2', backupTime: '03:00', backupKeep: '7', migration: '031',
};

const V1_ONLY_SETTINGS = ['apiKey', 'theme', 'updateCheckFrequency', 'autoUpdate', 'notificationsEnabled', 'pruneImages'];

/** Runs inside the caller's transaction. */
function up(db) {
    db.exec(`
        ALTER TABLE containers ADD COLUMN minAge INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE containers ADD COLUMN autoRestart INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE containers ADD COLUMN autoRestartFrequency TEXT NOT NULL DEFAULT '0 2 * * *';
        ALTER TABLE containers ADD COLUMN lastUpdateCronTime INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE containers ADD COLUMN containerGui TEXT;
        ALTER TABLE groups_ ADD COLUMN hash TEXT NOT NULL DEFAULT '';

        ALTER TABLE notification_links RENAME TO legacy_notification_links;
        ALTER TABLE notification_platforms RENAME TO legacy_notification_platforms;
        ALTER TABLE notification_triggers RENAME TO legacy_notification_triggers;
        CREATE TABLE notification_platforms (id INTEGER PRIMARY KEY, platform TEXT NOT NULL, parameters TEXT NOT NULL);
        CREATE TABLE notification_triggers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, label TEXT NOT NULL,
            description TEXT NOT NULL, event TEXT NOT NULL);
        CREATE TABLE notification_links (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, platform INTEGER NOT NULL,
            platform_parameters TEXT NOT NULL, trigger_ids TEXT NOT NULL);

        ALTER TABLE servers RENAME TO servers_v1;
        CREATE TABLE servers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL, apikey TEXT NOT NULL);
    `);

    const hashGroup = db.prepare('UPDATE groups_ SET hash = ? WHERE id = ?');
    for (const group of db.prepare('SELECT id, name FROM groups_').all()) hashGroup.run(md5(group.name), group.id);

    // Server 1 is this agent; its key is set from the environment on every start
    db.prepare("INSERT INTO servers (id, name, url, apikey) VALUES (1, 'Dockwatch', ?, '')").run(`http://localhost:${process.env.PORT || 9999}`);
    db.exec(`
        INSERT INTO servers (name, url, apikey) SELECT name, host, api_key FROM servers_v1 ORDER BY id;
        DROP TABLE servers_v1;
    `);

    const platform = db.prepare('INSERT INTO notification_platforms (id, platform, parameters) VALUES (?, ?, ?)');
    for (const [id, name, parameters] of PLATFORMS) platform.run(id, name, JSON.stringify(parameters));

    const trigger = db.prepare('INSERT INTO notification_triggers (name, label, description, event) VALUES (?, ?, ?, ?)');
    for (const row of TRIGGERS) trigger.run(...row);

    const drop = db.prepare('DELETE FROM settings WHERE key = ?');
    for (const key of V1_ONLY_SETTINGS) drop.run(key);
    const seed = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(SETTINGS)) seed.run(key, value);
}

module.exports = { name: '002_upstream_schema', up, PLATFORMS, TRIGGERS, SETTINGS };
