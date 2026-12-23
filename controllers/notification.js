// The agent runs no notification senders, so a test must not report success
const postNotificationTest = (req, res) => res.status(400).json({ code: 400, error: 'Notifications are not sent by dockwatch-agent' });

module.exports = { postNotificationTest };
