const { getContainerStats, getOverviewStats, getUsageMetrics } = require('../utils/containerStats');

// Unlike the other endpoints, upstream sends these without a `result` wrapper.
// Its `servers` parameter is ignored: an agent only reports on its own host.
const handle = (fn) => async (req, res) => {
    try {
        res.json({ code: 200, response: await fn() });
    } catch (error) {
        res.status(500).json({ code: 500, error: error.message });
    }
};

module.exports = {
    getStatsContainers: handle(getContainerStats),
    getStatsMetrics: handle(getUsageMetrics),
    getStatsOverview: handle(getOverviewStats),
};
