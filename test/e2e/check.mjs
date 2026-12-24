// Reads what `n8n execute --rawOutput` printed and what the mock received,
// and fails with a clear message when the package did not behave in real n8n.
// Usage: node check.mjs <execution.json> <requests.log>
import assert from 'node:assert/strict';
import fs from 'node:fs';

const [outFile, logFile] = process.argv.slice(2);
const raw = fs.readFileSync(outFile, 'utf8');
const start = raw.indexOf('{');
assert.ok(start >= 0, `n8n printed no JSON:\n${raw.slice(0, 2000)}`);
const execution = JSON.parse(raw.slice(start));
const runData = execution.data.resultData.runData;
const out = (node) => {
	assert.ok(runData[node], `node "${node}" did not run; ran: ${Object.keys(runData).join(', ')}`);
	const run = runData[node][0];
	assert.equal(run.error, undefined, `node "${node}" failed: ${run.error?.message}`);
	return run.data.main[0].map((i) => i.json);
};
const requests = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const sent = (method, path) => requests.filter((r) => r.method === method && r.path === path);

assert.deepEqual(requests.filter((r) => r.refused), [], 'a request went to a host that is not NetSuite');

// Credential: one token exchange with a valid PS256 assertion (the mock checks it), then every request authorised
assert.equal(sent('POST', '/services/rest/auth/oauth2/v1/token').length, 1, 'one token exchange for the whole workflow');
assert.ok(requests.filter((r) => !r.path.endsWith('/token')).every((r) => r.authed), 'every request carries the access token');
assert.ok(requests.every((r) => r.host === '1234567-sb1.suitetalk.api.netsuite.com'), 'account ID 1234567_SB1 becomes host 1234567-sb1');

// Get
assert.deepEqual(out('Get'), [{ id: '1', companyName: 'E2E Customer', links: [] }]);

// SuiteQL: the expression is resolved by n8n, bound as an escaped literal, links are removed
const query = out('Query');
assert.equal(query.length, 2);
assert.equal(query[0].q, "SELECT id FROM customer WHERE companyname = 'E2E Customer''s'");
assert.equal(query[0].links, undefined);
assert.equal(sent('POST', '/services/rest/query/v1/suiteql')[0].query, '?limit=2&offset=0');

// Create: 204 + Location becomes { success, id, location }; an object from an expression is accepted
assert.deepEqual(out('Create'), [
	{ success: true, id: '4711', location: 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/record/v1/customer/4711' },
]);
assert.deepEqual(JSON.parse(sent('POST', '/services/rest/record/v1/customer')[0].body), { companyName: 'New' });

// Error with "Continue": structured fields, and the PATCH is sent one time only
const [failed] = out('Bad Update');
assert.equal(failed.status, 400);
assert.deepEqual(failed.codes, ['INVALID_CONTENT']);
assert.deepEqual(failed.paths, ['item.items[0].quantity']);
assert.equal(failed.method, 'PATCH');
assert.equal(failed.path, '/services/rest/record/v1/salesOrder/7');
assert.equal(failed.attempts, 1);
assert.match(failed.error, /INVALID_CONTENT: Invalid value for the field\. \(field: item\.items\[0\]\.quantity\)/);
assert.equal(sent('PATCH', '/services/rest/record/v1/salesOrder/7').length, 1);

console.log(`e2e OK: ${Object.keys(runData).length} nodes ran in real n8n; ${requests.length} requests reached the mock`);
