// Port of dockerAutoRun() in upstream's functions/docker.php: a `docker run`
// command for the user to copy, rebuilt from inspect data.

// 300000000000 -> 300s -> 5m
function duration(nanoseconds) {
    const seconds = nanoseconds / 1e9;
    return seconds > 60 ? `${seconds / 60}m` : `${seconds}s`;
}

// Inside double quotes the shell still expands these
const q = (value) => String(value).replace(/[\\"$`]/g, '\\$&');
const quoted = (values) => values.map((v) => `"${q(v)}"`).join(' ');

// --health-cmd is run by the container's shell, so an exec-form check has to
// have its arguments quoted for it. CMD-SHELL is already a shell line.
const healthCommand = ([type, ...args]) => (type === 'CMD'
    ? args.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ')
    : args.join(' '));

const isFilled = (v) => Boolean(v) && (typeof v !== 'object' || Object.keys(v).length > 0);

function autoRun(container, image) {
    const config = container.Config || {};
    const host = container.HostConfig || {};
    const network = container.NetworkSettings || {};
    const lines = ['docker run \\', '  --detach \\'];
    const add = (text) => lines.push(`  ${text} \\`);
    const addEach = (flag, values) => { for (const v of values || []) add(`${flag} "${q(v)}"`); };

    add(`--name "${q(String(container.Name || '').trim())}"`);
    if (host.Privileged) add('--privileged');
    if (host.AutoRemove) add('--rm');
    if (host.Runtime) add(`--runtime "${q(host.Runtime)}"`);
    if (host.UTSMode) add(`--uts "${q(host.UTSMode)}"`);
    addEach('--volume', host.Binds);
    addEach('--volumes-from', host.VolumesFrom);
    addEach('--link', host.Links);

    if (isFilled(host.LogConfig)) {
        add(`--log-driver "${q(host.LogConfig.Type)}"`);
        for (const [key, value] of Object.entries(host.LogConfig.Config || {})) add(`--log-opt ${key}="${q(value)}"`);
    }

    const policy = host.RestartPolicy || {};
    add(`--restart "${policy.Name || ''}${policy.Name === 'on-failure' ? `:${policy.MaximumRetryCount}` : ''}"`);
    addEach('--add-host', host.ExtraHosts);
    addEach('--cap-add', host.CapAdd);
    addEach('--cap-drop', host.CapDrop);
    addEach('--device', (host.Devices || []).map((d) => `${d.PathOnHost}:${d.PathInContainer}:${d.CgroupPermissions}`));
    addEach('--security-opt', host.SecurityOpt);

    const sharedNetwork = String(host.NetworkMode || '').includes(':');
    if (sharedNetwork) {
        add(`--network "${q(host.NetworkMode)}"`);
    } else {
        if (config.Hostname) add(`--hostname "${q(config.Hostname)}"`);
        for (const [name, settings] of Object.entries(network.Networks || {})) {
            add(`--network "${q(name)}"`);
            addEach('--network-alias', settings.Aliases);
        }
        for (const [port, bindings] of Object.entries(network.Ports || {})) {
            // Only the first binding, like upstream
            if (bindings?.length) add(`--publish "${q(`${bindings[0].HostIp}:${bindings[0].HostPort}:${port}`)}"`);
        }
        if (host.PublishAllPorts) add('--publish-all');
    }

    const ipam = Object.values(network.Networks || {})[0]?.IPAMConfig;
    if (ipam?.IPv4Address) add(`--ip "${q(ipam.IPv4Address)}"`);
    if (ipam?.IPv6Address) add(`--ip6 "${q(ipam.IPv6Address)}"`);

    if (config.Tty) add('--tty');
    if (config.Domainname) add(`--domainname "${q(config.Domainname)}"`);
    // Omitted when it matches the image default
    if (config.User !== image.Config?.User && config.User) add(`--user "${q(config.User.trim())}"`);
    if (!sharedNetwork) addEach('--expose', Object.keys(config.ExposedPorts || {}));
    if (host.IpcMode) add(`--ipc "${q(host.IpcMode.trim())}"`);
    if (config.WorkingDir) add(`--workdir "${q(config.WorkingDir.trim())}"`);
    for (const env of config.Env || []) add(`--env "${q(env)}"`);

    const health = config.Healthcheck;
    if (health?.Test?.length && health.Test[0] !== 'NONE') {
        add(`--health-cmd "${q(healthCommand(health.Test))}"`);
        if (health.Interval) add(`--health-interval "${duration(health.Interval)}"`);
        if (health.Timeout) add(`--health-timeout "${duration(health.Timeout)}"`);
        if (health.Retries) add(`--health-retries "${health.Retries}"`);
        if (health.StartPeriod) add(`--health-start-period "${duration(health.StartPeriod)}"`);
    }

    for (const [label, value] of Object.entries(config.Labels || {})) {
        add(`--label "${q(label)}"="${q(value)}"`);
    }
    if (config.OpenStdin) add('--interactive');

    // --entrypoint takes one program; its arguments follow the image (upstream
    // puts them before it, where docker reads them as its own options)
    const [program, ...programArgs] = config.Entrypoint || [];
    if (program) add(`--entrypoint "${q(program)}"`);
    add(`"${q(config.Image)}"`);

    const command = [...programArgs, ...(config.Cmd || [])];
    if (command.length) add(quoted(command));

    return lines.join('\n').replace(/\\+$/, '');
}

module.exports = autoRun;
