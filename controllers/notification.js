const { notifyLink } = require('../utils/notify');

// Upstream's api/notification/test: {linkId, name}, with name a trigger's
const postNotificationTest = async (req, res) => {
    const { linkId, name } = req.params_;
    if (!linkId || !name) return res.status(400).json({ code: 400, error: 'Missing linkId or name parameter' });
    try {
        const { code, result } = await notifyLink(linkId, String(name));
        if (code === 200) return res.json({ code, response: { result: { code, result: null } } });
        // No response, or a redirect, is not a status this API can answer with
        const status = code >= 400 && code < 600 ? code : 500;
        return res.status(status).json({ code: status, error: `Test notification failed: ${result}` });
    } catch (error) {
        return res.status(500).json({ code: 500, error: error.message });
    }
};

module.exports = { postNotificationTest };
