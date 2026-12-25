import { it, expect, vi, beforeAll } from 'vitest';
import { createRequire } from 'module';
import { loadApp } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const { dumpTables, MIGRATION } = require('../../utils/upstreamDump.js');
const { SETTINGS } = require('../../utils/migrations/002_upstream_schema.js');

const run = (sql, ...args) => t.getDb().prepare(sql).run(...args);
let dump;

beforeAll(() => {
    run("INSERT INTO container_settings (id, hash, updates, frequency) VALUES (4, 'h', 1, '0 3 * * *')");
    run('INSERT INTO notification_link VALUES (2, ?, 3, ?, ?)', "it's", '{"a":"\\"b\\\\c\\nd"}', '["1"]');
    run("UPDATE settings SET value = ? WHERE name = 'serverName'", 'a\nb\0c\u001ad é');
    dump = dumpTables(t.getDb(), vi.fn());
});

it('has every table a restore needs, since that drops them all first', () => {
    expect(Object.keys(dump).sort()).toEqual([
        'container_group_link', 'container_groups', 'container_settings', 'intrusion_history', 'notification_link', 'notification_platform',
        'notification_trigger', 'security_scans', 'servers', 'settings', 'users', 'version',
    ]);
    for (const [table, sql] of Object.entries(dump)) {
        expect(sql).toContain('SET NAMES utf8mb4;');
        expect(sql).toContain(`DROP TABLE IF EXISTS \`${table}\`;`);
        expect(sql).toContain(`CREATE TABLE \`${table}\` (`);
    }
});

it('is at the migration its tables are at', () => {
    expect(dump.settings).toContain(`'migration','${MIGRATION}');`);
    expect(MIGRATION).toBe(SETTINGS.migration);
    expect(dump.settings).not.toContain("'022'");
});

it('has each row in a statement of its own, with NULL and numbers', () => {
    expect(dump.container_settings).toContain(
        'INSERT INTO `container_settings` (`id`, `hash`, `updates`, `frequency`, `restartUnhealthy`, `disableNotifications`, `shutdownDelay`, `shutdownDelaySeconds`, '
        + "`minAge`, `autoRestart`, `autoRestartFrequency`, `containerGui`, `lastUpdateCronTime`) VALUES ('4','h','1','0 3 * * *','0','0','0','0','0','0','0 2 * * *',NULL,'0');\n");
    expect(dump.settings.match(/^INSERT INTO/gm)).toHaveLength(t.getDb().prepare('SELECT COUNT(*) AS n FROM settings').get().n);
});

it('escapes what MySQL would read otherwise, and keeps a statement on one line', () => {
    expect(dump.notification_link).toContain(String.raw`(${'`id`, `name`, `platform`, `platform_parameters`, `trigger_ids`'}) VALUES ('2','it\'s','3','{\"a\":\"\\\"b\\\\c\\nd\"}','[\"1\"]');`);
    expect(dump.settings).toContain(String.raw`'a\nb\0c\Zd é'`);
});

it('holds nothing upstream refuses, even if the database does', () => {
    const warn = vi.fn();
    run("INSERT INTO container_settings (id, hash, updates, frequency) VALUES (5, 'long', 1, '1,2,3,4,5,6,7,8,9,10,11 4 * * *')");
    const { container_settings: sql } = dumpTables(t.getDb(), warn);
    expect(sql).toContain("('5','long','2','0 2 * * *',");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('container long'));
});

it('has no two rows that upstream takes for the same, as Restore stops at those', () => {
    const a = 'a'.repeat(100);
    run('INSERT INTO container_settings (id, hash) VALUES (6, ?), (7, ?)', `${a}x`, `${a}y`);
    run("INSERT INTO settings (name, value) VALUES ('Mine', 'first'), ('mine', 'second')");
    const { container_settings: containers, settings } = dumpTables(t.getDb(), vi.fn());
    expect(containers).toContain(`('6','${a}',`);
    expect(containers).toMatch(/\('7','[0-9a-f]{32}',/);
    expect(settings).toContain("'Mine','first'");
    expect(settings).toContain("'mine (2)','second'");
});
