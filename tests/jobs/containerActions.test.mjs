import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import os from 'node:os';
import { loadApp, lines } from '../helpers/app.mjs';

const require = createRequire(import.meta.url);
const t = loadApp();
const actions = require('../../utils/containerActions.js');
const { skipReason, isSelf } = require('../../utils/safety.js');
const getDocker = require('../../utils/docker.js');

const id = (char) => char.repeat(64);
const container = (char, name, networkMode = 'bridge') => ({ Id: id(char), Name: `/${name}`, HostConfig: { NetworkMode: networkMode } });

/** A host that lists and inspects the given containers. */
const host = (...containers) => (args) => {
    if (args[0] === 'ps') return { stdout: containers.map((c) => `${c.Id}\n`).join('') };
    if (args[0] === 'inspect') return { stdout: lines(...containers) };
    return { stdout: `${args.at(-1)}\n` };
};

const VPN = [
    container('a', 'vpn'),
    container('b', 'by-id', `container:${id('a')}`),
    container('c', 'by-name', 'container:vpn'),
    container('d', 'orphan', `container:${id('f')}`),
    container('e', 'plain'),
];

beforeEach(() => {
    t.reset();
    t.fileStore.writeJsonFile('dependency', {});
});

describe('refreshDependencies', () => {
    it('maps dependents to their parent by id and by name, omitting a gone parent', async () => {
        t.docker(host(...VPN));
        const expected = { vpn: { id: id('a'), containers: ['by-id', 'by-name'] } };
        expect(await actions.refreshDependencies()).toEqual(expected);
        expect(t.fileStore.readJsonFile('dependency')).toEqual(expected);
    });

    it('writes an empty map for a host without containers, without inspecting', async () => {
        t.fileStore.writeJsonFile('dependency', { vpn: { id: 'x', containers: ['y'] } });
        expect(await actions.refreshDependencies()).toEqual({});
        expect(t.fileStore.readJsonFile('dependency')).toEqual({});
        expect(t.args()).toEqual([['ps', '--all', '--quiet', '--no-trunc']]);
    });

    it.each(['ps', 'inspect'])('keeps the file when docker %s fails', async (failing) => {
        const file = { vpn: { id: 'x', containers: ['y'] } };
        t.fileStore.writeJsonFile('dependency', file);
        t.docker((args) => (args[0] === failing ? { code: 1, stderr: 'Cannot connect to the Docker daemon' } : host(...VPN)(args)));
        await expect(actions.refreshDependencies()).rejects.toThrow('Cannot connect');
        expect(t.fileStore.readJsonFile('dependency')).toEqual(file);
    });
});

describe('restartWithDependencies', () => {
    const changes = () => t.args().filter((a) => a[0] === 'container').map((a) => `${a[1]} ${a.at(-1)}`);

    it('restarts the parent, then each dependent', async () => {
        t.docker(host(...VPN));
        await actions.restartWithDependencies('vpn');
        expect(changes()).toEqual(['stop vpn', 'start vpn', 'stop by-id', 'start by-id', 'stop by-name', 'start by-name']);
    });

    it('restarts a container without dependents alone', async () => {
        t.docker(host(...VPN));
        await actions.restartWithDependencies('plain');
        expect(changes()).toEqual(['stop plain', 'start plain']);
    });

    it('waits for the steps already queued for the container', async () => {
        t.docker(host(...VPN));
        let release;
        const held = actions.inOrder('plain', () => new Promise((resolve) => { release = resolve; }));
        const restart = actions.restartWithDependencies('plain');
        await vi.waitFor(() => expect(t.args().some((a) => a[0] === 'inspect')).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(changes()).toEqual([]);
        release();
        await Promise.all([held, restart]);
        expect(changes()).toEqual(['stop plain', 'start plain']);
    });

    it('rejects a name the CLI would read as an option', async () => {
        await expect(actions.restartWithDependencies('--all')).rejects.toThrow('Invalid');
        expect(t.calls).toHaveLength(0);
    });
});

describe('createFromInspect', () => {
    afterEach(() => getDocker._setInstance(null));

    const inspect = { Name: '/dep', Config: { Image: 'app:1' }, HostConfig: { NetworkMode: 'container:old' } };

    it("creates under the parent's id from the dependency file, without starting", async () => {
        const createContainer = vi.fn(async () => ({ id: 'new' }));
        getDocker._setInstance({ createContainer });
        const file = { vpn: { id: 'parent', containers: ['dep'] } };

        expect(await actions.createFromInspect(inspect, file)).toEqual({ Id: 'new', debug: { dependencyFile: file } });

        const [{ _query, _body }] = createContainer.mock.calls[0];
        expect(_query).toEqual({ name: 'dep' });
        expect(_body.HostConfig.NetworkMode).toBe('container:parent');
        expect(t.calls).toHaveLength(0);
    });

    it("rejects with Docker's error", async () => {
        getDocker._setInstance({ createContainer: async () => { throw new Error('name in use'); } });
        await expect(actions.createFromInspect(inspect, {})).rejects.toThrow('name in use');
    });
});

describe('skipReason', () => {
    it.each(['lscr.io/linuxserver/swag', 'traefik:v3', 'cloudflare/cloudflared', 'ghcr.io/lusky3/dockwatch-agent:2',
        'caddy:2', 'jc21/nginx-proxy-manager', 'oznu/cloudflareddns'])('skips %s', (image) => {
        expect(skipReason(image, {})).toBe('listed');
    });

    it('does not skip other images', () => {
        expect(skipReason('postgres:17', {})).toBeNull();
    });

    it.each([['1', null], ['0', 'listed'], ['', 'listed']])('with overrideBlacklist %j is %j', (value, expected) => {
        expect(skipReason('lscr.io/linuxserver/swag', { overrideBlacklist: value })).toBe(expected);
    });
});

describe('isSelf', () => {
    const labelled = { Id: id('a'), Config: { Labels: { 'org.opencontainers.image.title': 'Dockwatch Agent' } } };
    const byHostname = { Id: `0123456789ab${'c'.repeat(52)}`, Config: { Labels: {} } };

    afterEach(() => vi.restoreAllMocks());

    it('is true for the image label and for a hostname prefix of the id', () => {
        vi.spyOn(os, 'hostname').mockReturnValue('0123456789ab');
        expect(isSelf(labelled)).toBe(true);
        expect(isSelf(byHostname)).toBe(true);
    });

    it('is false for another container', () => {
        vi.spyOn(os, 'hostname').mockReturnValue('0123456789ab');
        expect(isSelf({ Id: id('a'), Config: { Labels: { 'org.opencontainers.image.title': 'Other' } } })).toBe(false);
        expect(isSelf({ Id: id('a') })).toBe(false);
    });

    it('does not match every container when there is no hostname', () => {
        vi.spyOn(os, 'hostname').mockReturnValue('');
        expect(isSelf(byHostname)).toBe(false);
    });
});
