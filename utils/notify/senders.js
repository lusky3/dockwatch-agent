// Delivers one payload to one platform, as upstream's notification traits do.
// Addresses, headers and replies carry credentials: nothing here may log them,
// and `error` is returned with them masked.
const { buildTelegramMessage, buildMattermostMessage } = require('./messages');

const NOTIFIARR_URL = 'https://notifiarr.com/api/v1/notification/dockwatch';
const TIMEOUT_MS = 15_000;
const RETRY_MS = 5000;
const FINAL = new Set([200, 201, 400, 401]);
const ERROR_LENGTH = 200;

/** Each platform's parameters that are secret, and how to make its request. */
const PLATFORMS = {
    1: {
        name: 'Notifiarr',
        required: ['apikey'],
        secrets: ['apikey'],
        request: ({ apikey }, payload) => ({ url: NOTIFIARR_URL, headers: { 'x-api-key': String(apikey) }, body: payload }),
        reason: (reply) => reply?.details?.response,
    },
    2: {
        name: 'Telegram',
        required: ['botToken', 'chatId'],
        secrets: ['botToken'],
        request: ({ botToken, chatId }, payload, test) => ({
            url: `https://api.telegram.org/bot${botToken}/sendMessage`,
            body: { chat_id: chatId, text: buildTelegramMessage(payload, test), parse_mode: 'MarkdownV2', disable_web_page_preview: true },
        }),
        reason: (reply) => reply?.description,
    },
    3: {
        name: 'Mattermost',
        required: ['url'],
        secrets: ['url'],
        request: ({ url, username }, payload, test) => ({
            url: String(url),
            body: { text: buildMattermostMessage(payload, test), username: String(username ?? '').trim() },
        }),
        // No reason from the reply: it can echo part of the webhook address
        reason: () => undefined,
    },
};

/** {code, reply}; code 0 when there was no response. */
async function post({ url, headers, body }) {
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'user-agent': 'Dockwatch', ...headers },
            body: JSON.stringify(body),
            // A redirect would carry the key to another address
            redirect: 'manual',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const reply = await response.json().catch(() => null);
        return { code: response.status, reply };
    } catch (error) {
        // The message can hold the address, so only the kind of failure is kept
        return { code: 0, failure: error?.cause?.code ?? error?.name };
    }
}

function mask(message, secrets) {
    const masked = secrets.reduce((result, secret) => result.replaceAll(secret, '***'), String(message));
    return masked.replaceAll(/\s+/g, ' ').trim().slice(0, ERROR_LENGTH);
}

/**
 * Never rejects. Resolves {code, error}, with code 200 once delivered. A test
 * makes one attempt, so that the primary gets its answer in time.
 */
async function send(platform, parameters, payload, test) {
    const missing = platform.required.find((key) => !parameters[key]);
    if (missing) return { code: 400, error: `Missing ${missing}` };

    const request = platform.request(parameters, payload, test);
    let result = await post(request);
    if (!test && !FINAL.has(result.code)) {
        await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
        result = await post(request);
    }
    const { code, reply, failure } = result;
    if (code === 200 || code === 201) return { code: 200, error: '' };

    const secrets = platform.secrets.map((key) => String(parameters[key]));
    return { code, error: mask(platform.reason(reply) || failure || 'no reason given', secrets) };
}

module.exports = { PLATFORMS, send };
