const { runJson, assertRef } = require('../utils/dockerCli');
const { readJsonFile } = require('../utils/fileStore');
const buildCreatePayload = require('../utils/createPayload');

const fail = (res, code, error) => res.status(code).json({ code, error });

// A preview of the create request, like upstream. It must not touch the container.
const getContainerCreate = async (req, res) => {
    const { name } = req.params_;
    if (!name) return fail(res, 400, 'Missing name parameter');
    try {
        const inspect = JSON.parse(await runJson(['inspect', assertRef(name)]));
        if (!inspect[0]?.Config) return fail(res, 400, `Failed to get inspect for container: ${name}`);
        const preview = buildCreatePayload(inspect, readJsonFile('dependency'));
        res.json({ code: 200, response: { result: JSON.stringify(preview) } });
    } catch (error) {
        fail(res, error.status || 500, error.message);
    }
};

module.exports = { getContainerCreate };
