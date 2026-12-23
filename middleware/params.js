// Controllers read req.params_: query and body together, as upstream sends
// parameters in either, minus the routing and auth fields.
const HIDDEN = ['request', 'endpoint', 'apikey'];

const params = (req, res, next) => {
    req.params_ = { ...req.query, ...req.body };
    for (const key of HIDDEN) delete req.params_[key];
    next();
};

/** Query values are strings, so '0' and 'false' must read as false. */
const truthy = (v) => Boolean(v) && v !== '0' && v !== 'false';

module.exports = params;
module.exports.truthy = truthy;
