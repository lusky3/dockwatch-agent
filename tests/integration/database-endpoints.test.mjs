import { describe, it, expect, beforeEach } from 'vitest';
import { loadApp } from '../helpers/app.mjs';

const t = loadApp();
const db = (route) => `/api/database/${route}`;
const get = async (route) => (await t.get(db(route))).body.response.result;
const post = async (route, body) => (await t.post(db(route), body)).body.response.result;

beforeEach(() => {
    for (const table of ['container_group_link', 'container_settings', 'container_groups', 'notification_link']) t.getDb().prepare(`DELETE FROM ${table}`).run();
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

    it('lets a new server take the name of one removed in the same call', async () => {
        const a = add('a');
        const servers = await post('servers', { serverList: { 0: { name: 'a', url: 'http://n', apikey: 'k' }, [a]: { remove: true } } });
        expect(Object.values(servers).map((s) => s.url)).toContain('http://n');
    });

    it('refuses a name that is taken, and saves nothing of the call', async () => {
        const a = add('a');
        const b = add('b');
        for (const serverList of [{ [a]: { url: 'http://changed' }, [b]: { name: 'A ' } }, { 0: { name: 'b', url: 'x', apikey: 'k' } }]) {
            const res = await t.post(db('servers'), { serverList });
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ code: 400, error: expect.stringContaining('already in use') });
        }
        expect(Object.values(await get('servers')).map((s) => s.url)).not.toContain('http://changed');
        expect((await t.post(db('servers'), { serverList: { [a]: { name: 'a', url: 'http://a2' } } })).status).toBe(200);
        expect((await t.post(db('servers'), { serverList: { [a]: { apikey: 'x'.repeat(256) } } })).status).toBe(400);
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

    it.each([
        [{ frequency: '1,2,3,4,5,6,7,8,9,10,11 4 * * *' }, 'frequency is longer than 25 characters'],
        [{ autoRestartFrequency: '1,'.repeat(60) }, 'autoRestartFrequency is longer than 100 characters'],
        [{ shutdownDelaySeconds: 40000 }, 'shutdownDelaySeconds is not a whole number that can be stored'],
        [{ updates: 'often' }, 'updates is not a whole number that can be stored'],
    ])('refuses %j, which upstream cannot store', async (fields, error) => {
        await post('container/add', { hash: 'abc' });
        const before = await get('containers');
        for (const [route, hash] of [['update', 'abc'], ['add', 'def']]) {
            const res = await t.post(db(`container/${route}`), { hash, ...fields });
            expect(res.status).toBe(400);
            expect(res.body).toEqual({ code: 400, error });
        }
        expect(await get('containers')).toEqual(before);
    });

    it('accepts a cron of 25 characters, not counting extra spaces', async () => {
        await post('container/add', { hash: 'abc' });
        await post('container/update', { hash: 'abc', frequency: '1,2,3,4,5,6,7,8  4 * * 1-5', updates: '' });
        expect(Object.values(await get('containers'))[0]).toMatchObject({ frequency: '1,2,3,4,5,6,7,8 4 * * 1-5', updates: 0 });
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

describe('group names', () => {
    it('refuses a second group with the same hash', async () => {
        const id = await post('container/group/add', { name: 'media' });
        await post('group/container/update', { id, name: 'renamed' });
        const res = await t.post(db('container/group/add'), { name: 'media' });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ code: 400, error: 'A group was already added with this name' });
        expect(await get('groups')).toHaveLength(1);
        expect((await t.post(db('container/group/add'), { name: 'n'.repeat(151) })).status).toBe(400);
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

describe('sender names', () => {
    const link = (senderName, over = {}) => t.post(db('notification/link/add'), { platformId: 1, triggerIds: [1], platformParameters: {}, senderName, ...over });

    it('have to be unique, as upstream compares them', async () => {
        const [{ id }] = Object.values((await link('Café')).body.response.result);
        for (const name of ['Café', 'cafe', 'CAFÉ ']) {
            const res = await link(name);
            expect(res.status).toBe(400);
            expect(res.body.error).toContain('already in use');
        }
        expect((await link('other')).status).toBe(200);
        expect((await t.post(db('notification/link/update'), { linkId: id, senderName: 'Other' })).status).toBe(400);
        // Its own name is no conflict
        expect((await t.post(db('notification/link/update'), { linkId: String(id), senderName: 'Café' })).status).toBe(200);
        expect(Object.values(await get('links')).map((l) => l.name)).toEqual(['Café', 'other']);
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

    it('refuses a default schedule that upstream cannot store, and saves nothing of the call', async () => {
        const res = await t.post(db('settings'), { newSettings: { memThreshold: '55', updatesFrequency: '1,2,3,4,5,6,7,8,9,10,11 4 * * *' } });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('updatesFrequency is longer than 25 characters');
        expect((await get('settings')).memThreshold).not.toBe('55');
    });

    it('shows a primary its own newest migration, and lets it change neither that nor the stored one', async () => {
        expect(await post('settings', { newSettings: { migration: '031' } })).toMatchObject({ migration: '031' });
        await post('setting', { setting: 'migration', value: '-1' });
        expect((await get('settings')).migration).toBe('031');
        expect(t.getDb().prepare("SELECT value FROM settings WHERE name = 'migration'").get().value).toBe('022');
    });
});

describe('names and hashes upstream takes for the same', () => {
    it('are refused for a setting, with nothing of the call saved', async () => {
        await post('setting', { setting: 'mySetting', value: 'a' });
        for (const name of ['MYSETTING', 'mysétting ', 'updatesfrequency', 'Migration']) {
            const res = await t.post(db('settings'), { newSettings: { mySetting: 'b', [name]: 'c' } });
            expect(res.status, name).toBe(400);
            expect(res.body.error).toContain('already in use');
        }
        expect((await t.post(db('settings'), { newSettings: { twice: '1', Twice: '2' } })).status).toBe(400);
        expect(await get('settings')).toMatchObject({ mySetting: 'a' });
        expect(await get('settings')).not.toHaveProperty('twice');
        expect((await t.post(db('setting'), { setting: 'mySetting', value: 'c' })).status).toBe(200);
        t.getDb().prepare("DELETE FROM settings WHERE name = 'mySetting'").run();
    });

    it('are refused for a container', async () => {
        await post('container/add', { hash: 'abc' });
        expect((await t.post(db('container/add'), { hash: 'ABC' })).status).toBe(400);
        expect((await t.get(db('container/hash?hash=ABC'))).status).toBe(400);
        // Added again, it is left as it is
        expect((await t.post(db('container/add'), { hash: 'abc' })).status).toBe(200);
        expect(Object.values(await get('containers')).map((row) => row.hash)).toEqual(['abc']);
    });
});
