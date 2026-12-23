const { readJsonFile, writeJsonFile, FILES } = require('../utils/fileStore');
const { getExpandedProcessList } = require('../utils/processList');
const { runStrict, toJsonArray } = require('../utils/dockerCli');

// Upstream fills these from crons. The agent has none, so it answers live and
// keeps the stored file for when docker is unavailable.
const LIVE = {
    state: getExpandedProcessList,
    stats: async () => JSON.parse(toJsonArray(await runStrict(
        ['stats', '--all', '--no-trunc', '--no-stream', '--format', '{{json .}}'], { timeoutMs: 60_000 }))),
};

async function read(name) {
    if (LIVE[name]) {
        try {
            return await LIVE[name]();
        } catch { /* fall back to the stored file */ }
    }
    return readJsonFile(name);
}

function makeHandler(name) {
    return {
        get: async (req, res) => {
            try {
                res.json({ code: 200, response: { result: await read(name) } });
            } catch (error) {
                res.status(500).json({ code: 500, error: error.message });
            }
        },
        post: (req, res) => {
            const { contents } = req.params_;
            if (contents === undefined) return res.status(400).json({ code: 400, error: `Missing ${name} object data` });
            try {
                writeJsonFile(name, contents);
                res.json({ code: 200, response: { result: `${name}.json contents updated` } });
            } catch (error) {
                res.status(500).json({ code: 500, error: error.message });
            }
        }
    };
}

module.exports = Object.fromEntries(FILES.map((name) => [name, makeHandler(name)]));
