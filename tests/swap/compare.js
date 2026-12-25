// compare.js <expected.json> <actual.json>: two answers of the same API endpoint.
// Everything the agent had must be there with the same values. Upstream may have
// more, such as a row for its own container.
const fs = require('node:fs');

const [expected, actual] = process.argv.slice(2).map((file) => JSON.parse(fs.readFileSync(file, 'utf8')).response.result);
// These change on their own: when a container was last seen, the page last opened
const LIVE = new Set(['lastUpdateCronTime', 'currentPage']);
const problems = [];
let values = 0;

function compare(a, b, where) {
    if (a !== null && typeof a === 'object') {
        for (const [key, value] of Object.entries(a)) if (!LIVE.has(key)) compare(value, b?.[key], `${where}/${key}`);
        return;
    }
    values += 1;
    // MySQL's numbers can come as text
    if (b === undefined || String(a) !== String(b)) problems.push(`${where}: expected ${JSON.stringify(a)}, got ${JSON.stringify(b)}`);
}

compare(expected, actual, '');
console.log(problems.length ? problems.join('; ') : 'same');
if (!values) console.log('nothing to compare');
