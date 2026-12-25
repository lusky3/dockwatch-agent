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
        /** Names whose new containers start but do not stay up. An added one does so with `looping` set. */
        crashing: new Set(),
        down: false,
        /** hangs(args): the command is given up on. Docker carries it out only when land() is called. */
        hangs: () => false,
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

    const refOf = (mode) => /^container:(.*)/.exec(mode ?? '')?.[1];
    /** What the daemon fills in from the image when the request leaves it out. */
    const mergeConfig = (body, image) => {
        const own = structuredClone(body);
        delete own.HostConfig;
        delete own.NetworkingConfig;
        const keys = (list) => new Set((list ?? []).map((entry) => entry.split('=')[0]));
        if (!own.Entrypoint?.length) {
            if (!own.Cmd?.length) own.Cmd = image.Cmd;
            own.Entrypoint ??= image.Entrypoint;
        }
        if (own.Entrypoint?.length === 1 && own.Entrypoint[0] === '') own.Entrypoint = null;
        const set = keys(own.Env);
        own.Env = [...(own.Env ?? []), ...(image.Env ?? []).filter((entry) => !set.has(entry.split('=')[0]))];
        for (const key of ['Labels', 'ExposedPorts', 'Volumes']) own[key] = { ...image[key], ...own[key] };
        for (const key of ['User', 'WorkingDir', 'StopSignal', 'Healthcheck']) own[key] ||= image[key];
        return JSON.parse(JSON.stringify(own));
    };

    const gone = (ref) => ({ code: 1, stderr: `Error response from daemon: No such container: ${ref}` });
    const refused = (stderr) => ({ code: 1, stderr: `Error response from daemon: ${stderr}` });

    const commands = {
        stop(c) { c.State.Running = false; },
        kill(c) { c.State.Running = false; },
        start(c) {
            // As Docker, which then says the same as after a start
            if (c.State.Running) return undefined;
            for (const mode of ['NetworkMode', 'PidMode', 'IpcMode']) {
                const parent = refOf(c.HostConfig[mode]);
                if (parent && !host.find(parent)?.State.Running) return refused(`cannot join ${mode} of a non running container: ${parent}`);
                if (parent && host.find(parent).State.Restarting) return refused(`Container ${parent} is restarting, wait until the container is running`);
            }
            // Health is kept, so that a test decides when a container recovers
            c.State = { Health: c.State.Health, Running: true, Restarting: Boolean(c.looping) || (Boolean(c.isNew) && host.crashing.has(nameOf(c))), StartedAt: tick() };
        },
        restart(c) {
            c.State.Running = false;
            return commands.start(c);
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
            // Only older API versions tell which MAC address was set by the user
            if (args.at(-1).includes('MacAddress')) return missing.length ? gone(missing[0]) : { stdout: `${JSON.stringify(host.find(refs[0]).ownMac ?? null)}\n` };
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
            if (format === '{{json .}}') {
                return { stdout: lines(...host.containers.map((c) => ({
                    ID: c.Id, Names: nameOf(c), Image: c.Config.Image, State: c.State.Running ? 'running' : 'exited',
                }))) };
            }
            return { stdout: host.containers.map((c) => `${format.replace('{{.ID}}', c.Id).replace('{{.Names}}', nameOf(c))}\n`).join('') };
        }
        // What it does is left to the test
        if (args[0] === 'compose') return {};
        // Nothing is measured here
        if (args[0] === 'stats' || args[0] === 'images') return {};
        if (args[0] === 'inspect') return container(['container', ...args]);
        if (args[0] === 'container') return container(args);
        if (args[0] === 'image') return image(args);
        throw new Error(`unexpected docker ${args.join(' ')}`);
    }

    const late = [];
    /** Docker carries out what was given up on. */
    host.land = () => late.splice(0).forEach(answer);

    t.docker((args) => {
        if (host.hangs(args)) {
            late.push(args);
            return { timedOut: true };
        }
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
        if (host.containers.some((c) => nameOf(c) === name)) throw Object.assign(new Error(`Conflict. The container name "/${name}" is already in use`), { statusCode: 409 });
        const row = host.add(name, { id: `${created += 1}`.padStart(64, 'e'), image: body.Image, imageId: host.tags[body.Image] ?? sha('1'), running: false });
        // As sent, through JSON, so that a field the payload loses is lost here too
        const sent = JSON.parse(JSON.stringify(body));
        Object.assign(row, { isNew: true, NetworkSettings: { Networks: sent.NetworkingConfig.EndpointsConfig ?? {} }, HostConfig: sent.HostConfig, Config: mergeConfig(sent, host.images[row.Image]?.Config ?? {}) });
        host.after(['API', 'create', name]);
        return { id: row.Id };
    };
    getDocker._setInstance({ createContainer: host.createContainer });

    /** Every command that changes something, and creates. */
    host.changes = () => t.args().filter((a) => a[0] === 'API create'
        || (['container', 'image'].includes(a[0]) && a[1] !== 'inspect'));
    return host;
}
