// Keeps the API key and shell commands, which arrive in the query string, out of the log
const redactUrl = (url) => url.replace(/([?&](?:apikey|params)=)[^&]*/gi, '$1***');

module.exports = redactUrl;
