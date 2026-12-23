// An upstream primary calls /api/?request=docker/processList rather than the
// path. Rewrite to the path so the routers handle both.
const NAME = /^[A-Za-z]+(\/[A-Za-z]+){1,4}$/;

const dispatch = (req, res, next) => {
    // `endpoint` wins over `request`, as upstream
    const name = req.query.endpoint ?? req.query.request;
    if (req.path !== '/' || name === undefined) return next();
    // An absolute-form request line leaves a full URL here, which cannot be rewritten
    if (typeof name !== 'string' || !NAME.test(name) || !req.url.startsWith('/')) {
        return res.status(400).json({ code: 400, error: 'Invalid request parameter' });
    }
    const query = req.url.indexOf('?');
    req.url = `/${name}${query === -1 ? '' : req.url.slice(query)}`;
    next();
};

module.exports = dispatch;
