// Picks the links a notification goes to, from the tables the primary fills.
const getDb = require('../database');
const { appendLog } = require('../logger');
const { getSettings } = require('../settings');
const { filterPayload, testPayloads } = require('./messages');
const { PLATFORMS, send } = require('./senders');

function log(name, message) {
    console.log(`[notifications] ${name}: ${message}`);
    try {
        appendLog(`notifications/${name}`, message);
    } catch (error) {
        console.error(`Cannot write the notification log: ${error.message}`);
    }
}

const allLinks = () => getDb().prepare('SELECT id, platform_id AS platform, platform_parameters, trigger_ids FROM notification_link ORDER BY id').all();

function subscribers(trigger) {
    const id = getDb().prepare('SELECT id FROM notification_trigger WHERE name = ?').get(trigger)?.id;
    if (id === undefined) return [];
    return allLinks().filter((link) => {
        try {
            return [JSON.parse(link.trigger_ids)].flat().some((value) => Number(value) === id);
        } catch {
            log('notify', `link ${link.id}: unreadable triggers`);
            return false;
        }
    });
}

function parametersOf(link) {
    try {
        const parsed = JSON.parse(link.platform_parameters);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        // The parse error would quote the text, credentials included
        return null;
    }
}

/** The payload as the trigger sends it, with the name of this server. */
function prepare(trigger, payload) {
    const prepared = filterPayload(trigger, payload);
    const { serverName } = getSettings();
    if (serverName) prepared.server = { name: serverName };
    return prepared;
}

/** Never rejects, so one link cannot stop another. */
async function deliver(link, trigger, payload, test = false) {
    const platform = PLATFORMS[link.platform];
    let result;
    try {
        const parameters = parametersOf(link);
        if (!platform) result = { code: 400, error: 'Unknown platform' };
        else if (!parameters) result = { code: 400, error: 'Unreadable parameters' };
        else result = await send(platform, parameters, payload, test);
    } catch (error) {
        result = { code: 500, error: `Cannot build the notification (${error?.name})` };
    }
    const outcome = result.code === 200 ? 'sent, code 200' : `failed, code ${result.code}: ${result.error}`;
    log(platform?.name ?? 'notify', `link ${link.id}: ${trigger} ${outcome}`);
    return result;
}

/** Sends to every link subscribed to the trigger. Never rejects. */
async function notify(trigger, payload) {
    try {
        const links = subscribers(trigger);
        if (!links.length) return [];
        const prepared = prepare(trigger, payload);
        return await Promise.all(links.map(async (link) => ({ linkId: link.id, code: (await deliver(link, trigger, prepared)).code })));
    } catch (error) {
        log('notify', `${trigger} not sent: ${error?.message}`);
        return [];
    }
}

const failed = (code, error) => ({ code, result: `Code ${code}, ${error}` });

/** Sends the trigger's test payload to one link, whatever it subscribes to. */
async function notifyLink(linkId, trigger) {
    const link = allLinks().find((candidate) => candidate.id === Number(linkId));
    if (!link) return failed(400, 'Unknown notification link');
    const tests = testPayloads();
    if (!Object.hasOwn(tests, trigger)) return failed(400, 'Unknown notification trigger');
    const { code, error } = await deliver(link, trigger, prepare(trigger, tests[trigger]), true);
    return code === 200 ? { code, result: '' } : failed(code, error);
}

module.exports = { notify, notifyLink };
