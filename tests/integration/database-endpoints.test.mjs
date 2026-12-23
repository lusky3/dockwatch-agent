import { describe, it, expect, beforeEach } from 'vitest';
import { loadApp } from '../helpers/app.mjs';

const t = loadApp();
const db = (route) => `/api/database/${route}`;
const get = async (route) => (await t.get(db(route))).body.response.result;
const post = async (route, body) => (await t.post(db(route), body)).body.response.result;

beforeEach(() => {
    for (const table of ['group_container_links', 'containers', 'groups_', 'notification_links']) t.getDb().prepare(`DELETE FROM ${table}`).run();
    t.getDb().prepare('DELETE FROM servers WHERE id != 1').run();
});

describe('servers', () => {
    const add = (name) => t.getDb().prepare('INSERT INTO servers (name, url, apikey) VALUES (?, ?, ?)').run(name, `http://${name}`, 'k').lastInsertRowid;

    it('are returned keyed by id', async () => {
        const servers = await get('servers');
        expect(servers['1']).toMatchObject({ id: 1, name: 'Dockwatch' });
        expect(servers['1'].apikey).toBeTruthy();
    });

    it('updates one server and keeps the rest when serverList is an object', async () => {
        const a = add('a');
        const b = add('b');
        const servers = await post('servers', { serverList: { [a]: { name: 'A', url: 'http://new', apikey: 'n' } } });
        expect(servers[a]).toMatchObject({ name: 'A', url: 'http://new', apikey: 'n' });
        expect(servers[b]).toMatchObject({ name: 'b' });
        expect(Object.keys(servers)).toHaveLength(3);
    });

    it('inserts the entry keyed 0, also when the list arrives as an array', async () => {
        const servers = await post('servers', { serverList: [{ name: 'fresh', url: 'http://f', apikey: 'k' }] });
        expect(Object.values(servers).map((s) => s.name).sort()).toEqual(['Dockwatch', 'fresh']);
    });

    it('removes only servers flagged remove, and never server 1', async () => {
        const a = add('a');
        const b = add('b');
        const servers = await post('servers', { serverList: { 1: { remove: true }, [a]: { remove: true } } });
        expect(Object.keys(servers)).toEqual(['1', String(b)]);
    });

    it('does not change the key of server 1, which comes from the environment', async () => {
        const before = (await get('servers'))['1'].apikey;
        const servers = await post('servers', { serverList: { 1: { name: 'Renamed', url: 'http://x', apikey: 'other' } } });
        expect(servers['1']).toMatchObject({ name: 'Renamed', apikey: before });
    });

    it('400 without serverList', async () => {
        expect((await t.post(db('servers'), {})).status).toBe(400);
    });
});

describe('container settings', () => {
    it('creates the row on GET container/hash', async () => {
        expect(await get('container/hash?hash=abc')).toMatchObject({ hash: 'abc', updates: 2, frequency: '0 2 * * *', minAge: 0 });
        expect(Object.values(await get('containers'))).toHaveLength(1);
    });

    it('stores minAge, containerGui, autoRestart and lastUpdateCronTime', async () => {
        await post('container/add', { hash: 'abc', updates: 1, frequency: '0 3 * * *' });
        expect(await post('container/update', { hash: 'abc', minAge: '3', containerGui: 'http://gui', autoRestart: true, lastUpdateCronTime: 99 })).toBe('');
        const row = Object.values(await get('containers'))[0];
        expect(row).toMatchObject({ updates: 1, minAge: 3, containerGui: 'http://gui', autoRestart: 1, lastUpdateCronTime: 99 });
    });

    it('ignores unknown columns in container/update', async () => {
        await post('container/add', { hash: 'abc' });
        const res = await t.post(db('container/update'), { hash: 'abc', blacklist: 1, 'updates = 9 --': 1, hash2: 'x', frequency: 'f' });
        expect(res.status).toBe(200);
        expect(Object.values(await get('containers'))[0]).toMatchObject({ hash: 'abc', updates: 2, frequency: 'f' });
    });

    it('deletes a container row', async () => {
        await post('container/add', { hash: 'abc' });
        await post('container/delete', { hash: 'abc' });
        expect(await get('containers')).toEqual({});
    });
});

describe('groups', () => {
    it('returns the bare id from container/group/add and finds it by hash', async () => {
        const id = await post('container/group/add', { name: 'media' });
        expect(typeof id).toBe('number');
        const hash = '62933a2951ef01f4eafd9bdf4d3cd2f0';
        expect(await get(`container/group?hash=${hash}`)).toEqual({ id, hash, name: 'media' });
        expect(await get(`group/hash?hash=${hash}`)).toEqual({ id, hash, name: 'media' });
        expect(await get('container/group?hash=nope')).toEqual([]);
        expect(await get('groups')).toHaveLength(1);
    });

    it('links containers, renames and deletes', async () => {
        const groupId = await post('container/group/add', { name: 'media' });
        const container = await get('container/hash?hash=abc');
        await post('group/container/link/add', { groupId, containerId: container.id });
        expect(await get(`group/container/links?group=${groupId}`)).toMatchObject([{ hash: 'abc' }]);
        expect(await get('group/links')).toMatchObject([{ group_id: groupId, container_id: container.id }]);
        await post('group/container/link/remove', { groupId, containerId: container.id });
        expect(await get('group/links')).toEqual([]);
        await post('group/container/update', { id: groupId, name: 'renamed' });
        expect((await get('groups'))[0].name).toBe('renamed');
        await post('container/group/delete', { id: groupId });
        expect(await get('groups')).toEqual([]);
    });
});

describe('notifications', () => {
    const addLink = (over = {}) => t.post(db('notification/link/add?platformId=1'),
        { triggerIds: [1, 3], platformParameters: { apikey: 'x' }, senderName: 'updated', ...over });

    it('returns platforms and triggers keyed by id', async () => {
        expect((await get('notification/platforms'))['1']).toMatchObject({ platform: 'Notifiarr' });
        expect((await get('notification/triggers'))['12']).toMatchObject({ name: 'backup' });
    });

    it('adds a link with platformId in the query and returns the table', async () => {
        const table = (await addLink()).body.response.result;
        const [link] = Object.values(table);
        expect(link).toEqual({ id: link.id, name: 'updated', platform: 1, platform_parameters: '{"apikey":"x"}', trigger_ids: '[1,3]' });
        expect(await get('notification/links')).toEqual(table);
        expect(await get('links')).toEqual(table);
    });

    it('400 without platformId', async () => {
        expect((await t.post(db('notification/link/add'), { senderName: 's' })).status).toBe(400);
    });

    it('returns true for a trigger looked up by name when a link uses it', async () => {
        await addLink();
        expect(await get('notification/trigger/enabled?trigger=stateChange')).toBe(true);
        expect(await get('notification/trigger/enabled?trigger=health')).toBe(false);
        expect(await get('notification/trigger/enabled?trigger=nope')).toBe(false);
    });

    it('returns the platform id from notification/link/platform/name', async () => {
        await addLink();
        expect(await get('notification/link/platform/name?name=updated')).toBe(1);
        expect(await get('notification/link/platform/name?name=health')).toBeNull();
    });

    it('accepts link/update without platformId, and deletes', async () => {
        const [{ id }] = Object.values((await addLink()).body.response.result);
        const table = await post('notification/link/update', { linkId: id, triggerIds: [2], platformParameters: {}, senderName: 'n' });
        expect(table[id]).toMatchObject({ name: 'n', platform: 1, trigger_ids: '[2]', platform_parameters: '{}' });
        expect(await post('notification/link/delete', { linkId: id })).toEqual({});
    });
});

describe('users and settings', () => {
    it('has no users', async () => {
        expect(await get('users')).toEqual([]);
        const res = await t.post(db('users'), { userList: [{ username: 'u' }] });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Users are not supported by dockwatch-agent');
    });

    it('returns the settings table after saving', async () => {
        const settings = await post('settings', { newSettings: { cpuThreshold: '80', sseEnabled: false, autoPruneImages: true } });
        expect(settings).toMatchObject({ cpuThreshold: '80', sseEnabled: '', autoPruneImages: '1', migration: '031' });
        expect(await post('setting', { setting: 'cpuThreshold', value: 0 })).toMatchObject({ cpuThreshold: '0' });
        expect((await t.post(db('setting'), { setting: 'x' })).status).toBe(400);
        expect((await t.post(db('settings'), {})).status).toBe(400);
    });
});
