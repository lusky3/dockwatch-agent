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
const container = (char, name, networkMode = 'bridge') => ({ Id: id(char), Name: `/${name}`, HostConfig: { NetworkMode: networkMode }, State: { Running: true } });

/** A host that lists and inspects the given containers. */
const host = (...containers) => (args) => {
    if (args[0] === 'ps') return { stdout: containers.map((c) => `${c.Id} ${c.Name.slice(1)}\n`).join('') };
    if (args[0] === 'inspect') return { stdout: lines(...containers) };
    if (args[1] === 'inspect') return { stdout: lines(...containers.filter((c) => c.Name === `/${args[2]}`)) };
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
        expect(t.args()).toEqual([['ps', '--all', '--no-trunc', '--format', '{{.ID}} {{.Names}}']]);
    });

    it.each(['ps', 'inspect'])('keeps the file when docker %s fails', async (failing) => {
        const file = { vpn: { id: 'x', containers: ['y'] } };
        t.fileStore.writeJsonFile('dependency', file);
        t.docker((args) => (args[0] === failing ? { code: 1, stderr: 'Cannot connect to the Docker daemon' } : host(...VPN)(args)));
        await expect(actions.refreshDependencies()).rejects.toThrow('Cannot connect');
        expect(t.fileStore.readJsonFile('dependency')).toEqual(file);
    });
});

describe('refreshDependencies with a previous file', () => {
    const previous = (file) => t.fileStore.writeJsonFile('dependency', file);
    const gone = `container:${id('f')}`;

    it('moves dependents to the new ID of a recreated parent, merged with live ones', async () => {
        previous({ vpn: { id: id('f'), containers: ['old'] } });
        t.docker(host(container('a', 'vpn'), container('b', 'old', gone), container('c', 'new', 'container:vpn')));
        const map = await actions.refreshDependencies();
        expect(map).toEqual({ vpn: { id: id('a'), containers: ['old', 'new'] } });
        expect(t.fileStore.readJsonFile('dependency')).toEqual(map);
    });

    it('keeps the old id while the parent is absent', async () => {
        previous({ vpn: { id: id('f'), containers: ['old'] } });
        t.docker(host(container('b', 'old', gone)));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: id('f'), containers: ['old'] } });
    });

    it('drops dependents that are gone, have moved or left the network', async () => {
        previous({ vpn: { id: id('f'), containers: ['removed', 'moved', 'bridged'] } });
        t.docker(host(container('a', 'vpn'), container('e', 'other'),
            container('b', 'moved', 'container:other'), container('c', 'bridged')));
        expect(await actions.refreshDependencies()).toEqual({ other: { id: id('e'), containers: ['moved'] } });
    });

    it('never lists a name under two parents', async () => {
        previous({ one: { id: id('1'), containers: ['dep', 'dep'] }, two: { id: id('2'), containers: ['dep'] } });
        t.docker(host(container('b', 'dep', gone)));
        expect(await actions.refreshDependencies()).toEqual({ one: { id: id('1'), containers: ['dep'] } });
    });

    it.each([[[]], ['not json'], ['null'], [{ vpn: null }], [{ vpn: { id: 'x', containers: 'dep' } }]])(
        'ignores a previous file of %j', async (file) => {
            previous(file);
            t.docker(host(container('b', 'dep', gone)));
            expect(await actions.refreshDependencies()).toEqual({});
        });

    it('rejects and keeps the file when inspect answers in part', async () => {
        const file = { vpn: { id: id('a'), containers: ['dep'] } };
        previous(file);
        t.docker((args) => (args[0] === 'inspect'
            ? { code: 1, stdout: lines(container('a', 'vpn')), stderr: 'context deadline exceeded' }
            : host(container('a', 'vpn'), container('b', 'new', 'container:vpn'))(args)));
        await expect(actions.refreshDependencies()).rejects.toThrow('deadline');
        expect(t.fileStore.readJsonFile('dependency')).toEqual(file);
    });

    it('keeps entries for listed containers that have gone before the inspect', async () => {
        previous({ vpn: { id: id('a'), containers: ['dep'] } });
        const all = [container('a', 'vpn'), container('b', 'dep', 'container:vpn'),
            container('c', 'seen', `container:${id('a')}`)];
        t.docker((args) => (args[0] === 'inspect'
            ? { code: 1, stdout: lines(all[2]), stderr: 'Error: No such object: aaa' }
            : host(...all)(args)));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: id('a'), containers: ['dep', 'seen'] } });
    });

    it('matches a short id that only one container starts with', async () => {
        const twins = [{ ...container('1', 'x'), Id: `${'9'.repeat(12)}${'1'.repeat(52)}` },
            { ...container('2', 'y'), Id: `${'9'.repeat(12)}${'2'.repeat(52)}` }];
        t.docker(host(container('a', 'vpn'), container('b', 'short', `container:${'a'.repeat(12)}`),
            ...twins, container('c', 'unclear', `container:${'9'.repeat(12)}`)));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: id('a'), containers: ['short'] } });
    });
});

describe('containers set aside by an update', () => {
    beforeEach(() => actions._setRetryDelay(1));
    const stopped = (row) => ({ ...row, State: { Running: false } });
    const aside = stopped(container('b', 'app-dwa-old', `container:${id('a')}`));

    it('are not recorded as dependents, nor restarted with the parent', async () => {
        t.docker(host(container('a', 'vpn'), aside, container('c', 'app', `container:${id('a')}`)));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: id('a'), containers: ['app'] } });
        await actions.restartWithDependencies('vpn');
        expect(t.args().filter((a) => a[1] === 'restart' || a[1] === 'start').map((a) => a.at(-1))).toEqual(['vpn', 'app']);
    });

    it('are not carried over from an earlier file', async () => {
        t.fileStore.writeJsonFile('dependency', { vpn: { id: id('a'), containers: ['app-dwa-old'] } });
        t.docker(host(stopped(container('b', 'app-dwa-old', `container:${id('f')}`))));
        expect(await actions.refreshDependencies()).toEqual({});
    });

    // The parent's dependents still point at the old one's ID
    const OLD_PARENT = stopped(container('a', 'vpn-dwa-old'));
    const DEP = container('c', 'app', `container:${id('a')}`);

    it.each([
        ['no new one yet', [], id('a')],
        ['a new one', [container('e', 'vpn')], id('e')],
    ])('keep their dependents under the real name, with %s', async (_, others, parentId) => {
        t.docker(host(OLD_PARENT, DEP, ...others));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: parentId, containers: ['app'] } });
    });

    it('do not lose the dependent once the update is undone', async () => {
        t.docker(host(OLD_PARENT, DEP));
        await actions.refreshDependencies();
        t.docker(host(container('a', 'vpn'), DEP));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: id('a'), containers: ['app'] } });
    });

    it('do not lose the dependent once the update is finished', async () => {
        t.docker(host(OLD_PARENT, DEP));
        await actions.refreshDependencies();
        // The old parent has gone, and the dependent was not recreated
        t.docker(host(container('e', 'vpn'), DEP));
        expect(await actions.refreshDependencies()).toEqual({ vpn: { id: id('e'), containers: ['app'] } });
    });
});

describe('restartWithDependencies', () => {
    beforeEach(() => actions._setRetryDelay(1));
    const changes = () => t.args().filter((a) => a[0] === 'container' && a[1] !== 'inspect').map((a) => `${a[1]} ${a.at(-1)}`);

    it('restarts the parent, then each dependent', async () => {
        t.docker(host(...VPN));
        await actions.restartWithDependencies('vpn');
        expect(changes()).toEqual(['restart vpn', 'restart by-id', 'restart by-name']);
    });

    describe('with a chain of dependents', () => {
        // vpn <- app <- side, and vpn <- web
        const CHAIN = [container('a', 'vpn'), container('b', 'app', 'container:vpn'), container('c', 'side', `container:${id('b')}`), container('d', 'web', 'container:vpn')];

        it('restarts all of them, each after the one it is attached to', async () => {
            t.docker(host(...CHAIN));
            expect((await actions.restartWithDependencies('vpn')).map((r) => [r.name, r.ok])).toEqual([['vpn', true], ['app', true], ['web', true], ['side', true]]);
            expect(changes()).toEqual(['restart vpn', 'restart app', 'restart web', 'restart side']);
        });

        it('leaves only the branch of a failed one alone', async () => {
            t.docker((args) => {
                if (['restart', 'start'].includes(args[1]) && args.at(-1) === 'app') return { code: 1, stderr: 'no' };
                return host(...CHAIN)(args);
            });
            const results = await actions.restartWithDependencies('vpn');
            expect(results.map((r) => [r.name, r.ok])).toEqual([['vpn', true], ['app', false], ['web', true], ['side', false]]);
            expect(results[3].error).toContain('app');
            expect(changes()).not.toContain('restart side');
        });

        it('leaves the branch of one that does not stay up alone', async () => {
            const loop = { ...CHAIN[1], State: { Running: true, Restarting: true } };
            t.docker(host(CHAIN[0], loop, ...CHAIN.slice(2)));
            await actions.restartWithDependencies('vpn');
            expect(changes()).toEqual(['restart vpn', 'restart app', 'restart web']);
        });
    });

    it('restarts a container without dependents alone', async () => {
        t.docker(host(...VPN));
        await actions.restartWithDependencies('plain');
        expect(changes()).toEqual(['restart plain']);
    });

    it('honours the shutdown delay', async () => {
        const hash = require('node:crypto').createHash('md5').update('plain').digest('hex');
        t.getDb().prepare('INSERT INTO container_settings (hash, shutdownDelay, shutdownDelaySeconds) VALUES (?, 1, 200)').run(hash);
        t.docker(host(...VPN));
        await actions.restartWithDependencies('plain');
        expect(t.args().at(-1)).toEqual(['container', 'restart', '-t', '200', 'plain']);
        t.getDb().prepare('DELETE FROM container_settings').run();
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
        expect(changes()).toEqual(['restart plain']);
    });

    describe('and a prune', () => {
        const { updating, whilePruning } = require('../../utils/pruneLock.js');
        const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

        it('holds prunes off from before the first stop until the last start', async () => {
            const seen = [];
            t.docker((args) => { if (args[1] === 'restart') seen.push(updating()); return host(...VPN)(args); });
            await actions.restartWithDependencies('vpn');
            expect(seen).toEqual([true, true, true]);
            expect(updating()).toBe(false);
        });

        // The prune could be waiting for that queue
        it('waits for a running prune without taking the queue of the container', async () => {
            t.docker(host(...VPN));
            let release;
            const pruned = whilePruning(() => new Promise((resolve) => { release = resolve; }));
            const restart = actions.restartWithDependencies('plain');
            await settle();
            expect(changes()).toEqual([]);
            await actions.inOrder('plain', async () => {});
            release();
            await Promise.all([pruned, restart]);
            expect(changes()).toEqual(['restart plain']);
        });
    });

    it('reports every restart', async () => {
        t.docker(host(...VPN));
        expect(await actions.restartWithDependencies('vpn')).toEqual(
            ['vpn', 'by-id', 'by-name'].map((name) => ({ name, ok: true, error: null })));
    });

    /** The host, with `failing` commands refused and the named containers running. */
    const failing = (refused, running = ['vpn']) => (args) => {
        const command = `${args[1]} ${args.at(-1)}`;
        if (refused.includes(command)) return { code: 1, stderr: `cannot ${command}\n` };
        if (args[0] === 'container' && args[1] === 'inspect') return { stdout: lines({ Name: `/${args[2]}`, State: { Running: running.includes(args[2]) } }) };
        return host(...VPN)(args);
    };

    it('carries on past a dependent that fails, and reports it', async () => {
        t.docker(failing(['restart by-id', 'start by-id']));
        expect(await actions.restartWithDependencies('vpn')).toEqual([
            { name: 'vpn', ok: true, error: null },
            { name: 'by-id', ok: false, error: 'cannot start by-id' },
            { name: 'by-name', ok: true, error: null },
        ]);
    });

    it('starts a container again whose restart left it stopped', async () => {
        let refusals = 1;
        t.docker((args) => (args[1] === 'start' && refusals-- > 0 ? { code: 1, stderr: 'busy' } : failing(['restart plain'])(args)));
        expect(await actions.restartWithDependencies('plain')).toEqual([{ name: 'plain', ok: true, error: null }]);
        expect(changes()).toEqual(['restart plain', 'start plain', 'start plain']);
    });

    it('reports a restart that did not stop the container', async () => {
        t.docker(failing(['restart plain'], ['plain']));
        expect(await actions.restartWithDependencies('plain')).toEqual([{ name: 'plain', ok: false, error: 'cannot restart plain' }]);
        expect(changes()).toEqual(['restart plain']);
    });

    // Stopped, they could not start again
    it('leaves the dependents alone when the parent is in a crash loop', async () => {
        const loop = { ...VPN[0], State: { Running: true, Restarting: true } };
        t.docker(host(loop, ...VPN.slice(1)));
        const results = await actions.restartWithDependencies('vpn');
        expect(results.map((r) => r.ok)).toEqual([true, false, false]);
        expect(results[1].error).toContain('vpn is not up');
        expect(changes()).toEqual(['restart vpn']);
    });

    it('waits for the stop grace period of the container', async () => {
        t.docker(host({ ...VPN[4], Config: { StopTimeout: 600 } }));
        await actions.restartWithDependencies('plain');
        expect(t.calls.find((c) => c.args[1] === 'restart').opts.timeout).toBe(630_000);
    });

    it('leaves the dependents alone when the parent does not restart', async () => {
        t.docker(failing(['restart vpn', 'start vpn'], []));
        const results = await actions.restartWithDependencies('vpn');
        expect(results.map((r) => [r.name, r.ok])).toEqual([['vpn', false], ['by-id', false], ['by-name', false]]);
        expect(results[1].error).toContain('vpn');
        expect(changes()).toEqual(['restart vpn', 'start vpn', 'start vpn']);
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
