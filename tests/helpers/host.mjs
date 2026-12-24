// A fake Docker host that keeps state, so a test can check what an update left
// behind as well as the commands it ran.
import { createRequire } from 'module';
import { lines } from './app.mjs';

const require = createRequire(import.meta.url);
const getDocker = require('../../utils/docker.js');

export const id = (char) => char.repeat(64);
export const sha = (char) => `sha256:${id(char)}`;

const NEVER = '0001-01-01T00:00:00Z';

export function fakeHost(t) {
    let clock = Date.parse('2026-01-01T00:00:00Z');
    let created = 0;
    const host = {
        containers: [],
        /** Image rows by ID, and the image ID each tag means here and at the registry. */
        images: {},
        tags: {},
        remote: {},
        /** Names whose new containers start but do not stay up. */
        crashing: new Set(),
        down: false,
        /** fail(args) returns stderr for a command that is to fail, before it does anything. */
        fail: () => null,
        /** onCreate(name) may throw. */
        onCreate: () => {},
        /** Called with the arguments of each command that succeeds. */
        after: () => {},
    };
    const tick = () => new Date(clock += 1000).toISOString();
    const nameOf = (c) => c.Name.slice(1);

    // As Docker: a full ID, then a name, then the start of one ID
    host.find = (ref) => {
        const exact = host.containers.find((c) => c.Id === ref) || host.containers.find((c) => nameOf(c) === ref);
        const starting = host.containers.filter((c) => c.Id.startsWith(ref));
        return exact || (starting.length === 1 ? starting[0] : undefined);
    };
    host.image = (imageId, fields = {}) => {
        host.images[imageId] = { Id: imageId, RepoTags: [], RepoDigests: [], Config: { Labels: {}, Env: [] }, ...fields };
    };
    host.add = (name, { id: containerId, image = 'app:1', imageId = sha('1'), running = true, network = 'bridge', labels = {}, ...hostConfig } = {}) => {
        const row = {
            Id: containerId, Name: `/${name}`, Image: imageId,
            Config: { Image: image, Labels: labels, Env: [] },
            HostConfig: { NetworkMode: network, AutoRemove: false, ...hostConfig },
            NetworkSettings: { Networks: {} }, Mounts: [],
            State: { Running: running, Restarting: false, StartedAt: running ? tick() : NEVER },
        };
        host.containers.push(row);
        return row;
    };
    /** {name: running} of every container. */
    host.state = () => Object.fromEntries(host.containers.map((c) => [nameOf(c), c.State.Running]));

    const gone = (ref) => ({ code: 1, stderr: `Error response from daemon: No such container: ${ref}` });
    const refused = (stderr) => ({ code: 1, stderr: `Error response from daemon: ${stderr}` });

    const commands = {
        stop(c) { c.State.Running = false; },
        start(c) {
            const [, parent] = /^container:(.*)/.exec(c.HostConfig.NetworkMode) || [];
            if (parent && !host.find(parent)?.State.Running) return refused(`cannot join network of a non running container: ${parent}`);
            c.State = { Running: true, Restarting: Boolean(c.isNew) && host.crashing.has(nameOf(c)), StartedAt: tick() };
        },
        rm(c, args) {
            if (c.State.Running && !args.includes('-f')) return refused('container is running');
            host.containers.splice(host.containers.indexOf(c), 1);
        },
    };

    function container(args) {
        const [, command, ...rest] = args;
        if (command === 'inspect') {
            const refs = rest.slice(0, rest.indexOf('--format'));
            const missing = refs.filter((ref) => !host.find(ref));
            return {
                code: missing.length ? 1 : 0,
                stdout: lines(...refs.map(host.find).filter(Boolean)),
                stderr: missing.map((ref) => gone(ref).stderr).join('\n'),
            };
        }
        if (command === 'rename') {
            const [from, to] = rest;
            if (!host.find(from)) return gone(from);
            if (host.containers.some((c) => nameOf(c) === to)) return refused(`Conflict. The container name "/${to}" is already in use`);
            host.find(from).Name = `/${to}`;
            return {};
        }
        const target = host.find(args.at(-1));
        return target ? commands[command](target, args) || {} : gone(args.at(-1));
    }

    function image([, command, ref]) {
        if (command === 'pull') {
            if (host.remote[ref]) host.tags[ref] = host.remote[ref];
            return {};
        }
        const row = host.images[ref] || host.images[host.tags[ref]];
        if (!row) return { code: 1, stderr: `Error response from daemon: No such image: ${ref}` };
        if (command === 'inspect') return { stdout: lines(row) };
        if (host.containers.some((c) => c.Image === row.Id)) return refused('conflict: image is being used');
        delete host.images[row.Id];
        return {};
    }

    function answer(args) {
        if (args[0] === 'ps') {
            const format = args.at(-1);
            return { stdout: host.containers.map((c) => `${format.replace('{{.ID}}', c.Id).replace('{{.Names}}', nameOf(c))}\n`).join('') };
        }
        if (args[0] === 'inspect') return container(['container', ...args]);
        if (args[0] === 'container') return container(args);
        if (args[0] === 'image') return image(args);
        throw new Error(`unexpected docker ${args.join(' ')}`);
    }

    t.docker((args) => {
        if (host.down) return { code: 1, stderr: 'Cannot connect to the Docker daemon. Is the docker daemon running?' };
        const stderr = host.fail(args);
        if (stderr) return { code: 1, stderr };
        const result = answer(args);
        if (!result.code) host.after(args);
        return result;
    });

    host.createContainer = async ({ _query: { name }, _body: body }) => {
        t.calls.push({ args: ['API create', name] });
        if (host.down) throw new Error('connect ECONNREFUSED');
        await host.onCreate(name);
        if (host.containers.some((c) => nameOf(c) === name)) throw new Error(`Conflict. The container name "/${name}" is already in use`);
        const row = host.add(name, { id: `${created += 1}`.padStart(64, 'e'), image: body.Image, imageId: host.tags[body.Image] ?? sha('1'), running: false });
        Object.assign(row, { isNew: true, HostConfig: body.HostConfig, Config: { ...row.Config, Labels: body.Labels } });
        host.after(['API', 'create', name]);
        return { id: row.Id };
    };
    getDocker._setInstance({ createContainer: host.createContainer });

    /** Every command that changes something, and creates. */
    host.changes = () => t.args().filter((a) => a[0] === 'API create'
        || (['container', 'image'].includes(a[0]) && a[1] !== 'inspect'));
    return host;
}
