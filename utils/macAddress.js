// Inspect data shows the MAC address of an endpoint, whoever chose it. Sent
// back in a create request, one that Docker made up would be fixed for good.
const { runStrict } = require('./dockerCli');

// Newer versions no longer say which address was set by the user (last in 1.51)
const API_VERSION = '1.44';

/** The address set for the container's own network, '' if Docker generated it, or null if Docker cannot tell. */
async function configuredMac(id) {
    try {
        const args = ['container', 'inspect', id, '--format', '{{json (index .Config "MacAddress")}}'];
        return JSON.parse(await runStrict(args, { env: { DOCKER_API_VERSION: API_VERSION } })) ?? '';
    } catch {
        return null;
    }
}

/**
 * A copy of a container's inspect data with only a MAC address the user set. Those
 * of further networks cannot be told apart and stay.
 */
async function withOwnMac(inspect) {
    const mode = inspect.HostConfig?.NetworkMode;
    const network = mode === 'default' ? 'bridge' : mode;
    // Docker does not tell for a network given by ID, which is no key here
    if (!Object.hasOwn(inspect.NetworkSettings?.Networks ?? {}, network)) return inspect;
    const mac = await configuredMac(inspect.Id);
    if (mac === null) return inspect;
    const copy = structuredClone(inspect);
    copy.NetworkSettings.Networks[network].MacAddress = mac;
    // Where older versions have it, and only if the user set it
    if (mac) copy.Config.MacAddress = mac;
    return copy;
}

/** Whether an endpoint has the address that Docker before 28 derived from its IPv4 address. The next user of the IP would get it too. */
function isDerivedMac({ MacAddress: mac, IPAddress: ip }) {
    if (!mac || !ip) return false;
    const bytes = ip.split('.').map((byte) => Number(byte).toString(16).padStart(2, '0'));
    return mac.toLowerCase() === ['02', '42', ...bytes].join(':');
}

module.exports = { withOwnMac, isDerivedMac };
