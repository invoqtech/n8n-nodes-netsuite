// Offline tests of NetSuite.execute() (node version 2): every resource/operation, paging,
// item handling, and NetSuite errors wrapped exactly as n8n-core wraps them (NodeApiError).
const test = require('node:test');
const assert = require('node:assert/strict');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { SUITEQL_TEMPLATES } = require('../dist/nodes/NetSuite/utils.js');
const { executeContext, netsuiteHttpError, nsErrorBody } = require('./helpers/context');

const REST = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest';
const RESTLET = 'https://1234567-sb1.restlets.api.netsuite.com/app/site/hosting/restlet.nl';
const run = async (opts) => {
	const h = executeContext(opts);
	const out = await new NetSuite().execute.call(h.ctx);
	return { ...h, json: out[0].map((i) => i.json) };
};
const rec = (operation, extra = {}) => ({ resource: 'record', operation, recordType: 'customer', ...extra });

// ---------------------------------------------------------------- Record
test('record get: URL, auth credential, fields and expandSubResources', async () => {
	const { calls, json } = await run({
		params: rec('get', { recordId: '42', additionalOptions: { fields: 'id,email', expandSubResources: true } }),
		responses: [{ id: '42', email: 'a@b.c' }],
	});
	assert.equal(calls[0].credentialName, 'netSuiteInvoqApi');
	assert.equal(calls[0].method, 'GET');
	assert.equal(calls[0].url, `${REST}/record/v1/customer/42`);
	assert.deepEqual(calls[0].qs, { fields: 'id,email', expandSubResources: 'true' });
	assert.deepEqual(json, [{ id: '42', email: 'a@b.c' }]);
});

test('record get without ID fails without calling NetSuite', async () => {
	await assert.rejects(run({ params: rec('get', { recordId: '' }) }), /Record ID is required/);
});

test('record getAll (limit) makes one call with the limit', async () => {
	const { calls, json } = await run({
		params: rec('getAll', { recordReturnAll: false, recordLimit: 2 }),
		responses: [{ items: [{ id: '1' }, { id: '2' }], links: [{ rel: 'next', href: `${REST}/record/v1/customer?limit=2&offset=2` }] }],
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].qs, { limit: 2, offset: 0 });
	assert.deepEqual(json.map((r) => r.id), ['1', '2']);
});

test('record getAll (return all) pages by offset until hasMore is false', async () => {
	const page = (n, more) => ({ items: Array.from({ length: n }, (_, i) => ({ id: String(i) })), hasMore: more });
	const { calls, json } = await run({
		params: rec('getAll', { recordReturnAll: true }),
		responses: [page(1000, true), page(1000, true), page(3, false)],
	});
	assert.deepEqual(calls.map((c) => c.qs), [
		{ limit: 1000, offset: 0 },
		{ limit: 1000, offset: 1000 },
		{ limit: 1000, offset: 2000 },
	]);
	assert.ok(calls.every((c) => c.url === `${REST}/record/v1/customer`));
	assert.equal(json.length, 2003);
});

test('record create posts the JSON fields', async () => {
	const { calls } = await run({
		params: rec('create', { fields: { jsonFields: '{"companyname":"Acme"}' } }),
		responses: [{}],
	});
	assert.equal(calls[0].method, 'POST');
	assert.equal(calls[0].url, `${REST}/record/v1/customer`);
	assert.deepEqual(calls[0].body, { companyname: 'Acme' });
});

test('record create with invalid JSON fails with the offending value', async () => {
	await assert.rejects(
		run({ params: rec('create', { fields: { jsonFields: '{bad' } }) }),
		/Invalid JSON in Fields.*\{bad/,
	);
});

test('record update PATCHes the record', async () => {
	const { calls } = await run({
		params: rec('update', { recordId: '7', fields: { jsonFields: '{"email":"x@y.z"}' } }),
		responses: [{}],
	});
	assert.equal(calls[0].method, 'PATCH');
	assert.equal(calls[0].url, `${REST}/record/v1/customer/7`);
	assert.deepEqual(calls[0].body, { email: 'x@y.z' });
});

test('record upsert PUTs to the NetSuite external ID path (eid:VALUE)', async () => {
	// NetSuite REST upsert: PUT /record/v1/{type}/eid:{externalId}
	const { calls } = await run({
		params: rec('upsert', { externalIdField: 'externalid', externalIdValue: 'CUST-1', fields: { jsonFields: '{}' } }),
		responses: [{}],
	});
	assert.equal(calls[0].method, 'PUT');
	assert.equal(calls[0].url, `${REST}/record/v1/customer/eid:CUST-1`);
});

test('record upsert URL-encodes the external ID', async () => {
	const { calls } = await run({
		params: rec('upsert', { externalIdField: 'externalid', externalIdValue: 'A/B C', fields: { jsonFields: '{}' } }),
		responses: [{}],
	});
	assert.equal(calls[0].url, `${REST}/record/v1/customer/eid:A%2FB%20C`);
});

test('record delete returns success with the ID', async () => {
	const { calls, json } = await run({ params: rec('delete', { recordId: '9' }), responses: [''] });
	assert.equal(calls[0].method, 'DELETE');
	assert.deepEqual(json, [{ success: true, id: '9' }]);
});

test('record type from a resource locator in "list" mode is used as-is', async () => {
	const { calls } = await run({
		params: rec('get', { recordType: 'salesorder', recordId: '1' }),
		responses: [{}],
	});
	assert.equal(calls[0].url, `${REST}/record/v1/salesorder/1`);
});

// ---------------------------------------------------------------- SuiteQL
test('suiteql custom query: one page, transient header, limit/offset', async () => {
	const { calls, json } = await run({
		params: { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT id FROM customer', returnAll: false, limit: 50 },
		responses: [{ items: [{ id: '1' }], hasMore: false }],
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, `${REST}/query/v1/suiteql`);
	assert.deepEqual(calls[0].qs, { limit: 50, offset: 0 });
	assert.deepEqual(calls[0].body, { q: 'SELECT id FROM customer' });
	assert.equal(calls[0].headers.Prefer, 'transient');
	assert.deepEqual(json, [{ id: '1' }]);
});

test('suiteql with a limit above one page keeps paging until the limit is reached', async () => {
	const page = (n, more) => ({ items: Array.from({ length: n }, (_, i) => ({ i })), hasMore: more });
	const { calls, json } = await run({
		params: { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT 1', returnAll: false, limit: 1500 },
		responses: [page(1000, true), page(1000, true)],
	});
	assert.equal(calls.length, 2);
	assert.equal(json.length, 1500);
});

test('suiteql return all pages by offset until hasMore is false', async () => {
	const page = (n, more) => ({ items: Array.from({ length: n }, (_, i) => ({ i })), hasMore: more });
	const { calls, json } = await run({
		params: { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT 1', returnAll: true },
		responses: [page(1000, true), page(1000, true), page(3, false)],
	});
	assert.deepEqual(calls.map((c) => c.qs), [
		{ limit: 1000, offset: 0 },
		{ limit: 1000, offset: 1000 },
		{ limit: 1000, offset: 2000 },
	]);
	assert.equal(json.length, 2003);
});

test('suiteql return all stops on an empty page even if hasMore stays true', async () => {
	const { calls } = await run({
		params: { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT 1', returnAll: true },
		responses: [{ items: [{ a: 1 }], hasMore: true }, { items: [], hasMore: true }],
	});
	assert.equal(calls.length, 2);
});

for (const key of Object.keys(SUITEQL_TEMPLATES).filter((k) => k !== 'custom')) {
	test(`suiteql template "${key}" sends its query`, async () => {
		const { calls } = await run({
			params: { resource: 'suiteql', operation: 'execute', queryTemplate: key, returnAll: false, limit: 10 },
			responses: [{ items: [] }],
		});
		assert.equal(calls[0].body.q, SUITEQL_TEMPLATES[key]);
	});
}

// ---------------------------------------------------------------- Restlet
test('restlet GET sends script, deploy and extra params', async () => {
	const { calls } = await run({
		params: { resource: 'restlet', operation: 'get', scriptId: 123, deployId: 2, restletParams: { parameter: [{ name: 'a', value: '1' }, { name: '', value: 'skip' }] } },
		responses: [{ ok: true }],
	});
	assert.equal(calls[0].method, 'GET');
	assert.equal(calls[0].url, RESTLET);
	assert.deepEqual(calls[0].qs, { script: '123', deploy: '2', a: '1' });
	assert.equal(calls[0].body, undefined);
});

test('restlet POST sends the JSON body', async () => {
	const { calls } = await run({
		params: { resource: 'restlet', operation: 'post', scriptId: 1, restletBody: '{"x":1}' },
		responses: [{ ok: true }],
	});
	assert.equal(calls[0].method, 'POST');
	assert.deepEqual(calls[0].body, { x: 1 });
});

test('restlet POST with invalid JSON body fails', async () => {
	await assert.rejects(
		run({ params: { resource: 'restlet', operation: 'post', scriptId: 1, restletBody: 'nope' } }),
		/Invalid JSON in Restlet Body/,
	);
});

// ---------------------------------------------------------------- Items & errors
test('each input item produces its own request', async () => {
	const { calls, json } = await run({
		params: [rec('get', { recordId: '1' }), rec('get', { recordId: '2' })],
		responses: [{ id: '1' }, { id: '2' }],
	});
	assert.deepEqual(calls.map((c) => c.url.split('/').pop()), ['1', '2']);
	assert.deepEqual(json.map((r) => r.id), ['1', '2']);
});

test('continueOnFail keeps going and records the error per item', async () => {
	const { json } = await run({
		continueOnFail: true,
		params: [rec('get', { recordId: '' }), rec('get', { recordId: '2' })],
		responses: [{ id: '2' }],
	});
	assert.match(json[0].error, /Record ID is required/);
	assert.deepEqual(json[1], { id: '2' });
});

const NS_404 = () => netsuiteHttpError(404, nsErrorBody(404, 'Record not found', 'NONEXISTENT_ID', 'The record instance does not exist. Provide a valid record instance ID.'));
const NS_401 = () => netsuiteHttpError(401, nsErrorBody(401, 'Unauthorized', 'INVALID_LOGIN', 'Invalid login attempt.'));
const NS_429 = () => netsuiteHttpError(429, nsErrorBody(429, 'Too Many Requests', 'SSS_REQUEST_LIMIT_EXCEEDED', 'Request limit exceeded.'));

test('a NetSuite 404 surfaces the NetSuite error code and detail', async () => {
	const { json } = await run({ continueOnFail: true, params: rec('get', { recordId: '999' }), responses: [NS_404()] });
	assert.match(json[0].error, /NONEXISTENT_ID/);
});

test('a NetSuite 404 adds the "record not found" hint', async () => {
	const { json } = await run({ continueOnFail: true, params: rec('get', { recordId: '999' }), responses: [NS_404()] });
	assert.match(json[0].error, /Record or resource not found/);
});

test('a NetSuite 401 adds the M2M credential hint', async () => {
	const { json } = await run({ continueOnFail: true, params: rec('get', { recordId: '1' }), responses: [NS_401()] });
	assert.match(json[0].error, /Authentication failed/);
});

test('a concurrency limit (429) with retries off reports the NetSuite error code', async () => {
	const { json, calls } = await run({
		continueOnFail: true,
		params: rec('get', { recordId: '1', requestOptions: { maxRetries: 0 } }),
		responses: [NS_429()],
	});
	assert.equal(calls.length, 1);
	assert.match(json[0].error, /SSS_REQUEST_LIMIT_EXCEEDED/);
});

test('a concurrency limit (429) is retried and the item then succeeds', async () => {
	const { json, calls } = await run({
		params: rec('get', { recordId: '1' }),
		responses: [netsuiteHttpError(429, nsErrorBody(429, 'Too Many Requests', 'SSS_REQUEST_LIMIT_EXCEEDED', 'x'), { 'retry-after': '0' }), { id: '1' }],
	});
	assert.equal(calls.length, 2);
	assert.deepEqual(json, [{ id: '1' }]);
});

test('without continueOnFail an API error stops the node with the item index', async () => {
	await assert.rejects(
		run({ params: rec('get', { recordId: '999' }), responses: [NS_404()] }),
		// v2: a NodeApiError, so n8n shows the HTTP status
		(e) => e.name === 'NodeApiError' && e.httpCode === '404' && e.context?.itemIndex === 0,
	);
});

test('error parsing still reads a JSON body passed as a description string', () => {
	const { parseNetSuiteError } = require('../dist/nodes/NetSuite/utils.js');
	const err = Object.assign(new Error('boom'), {
		description: JSON.stringify(nsErrorBody(400, 'Bad Request', 'USER_ERROR', 'Invalid field value.')),
		statusCode: 400,
	});
	assert.match(parseNetSuiteError(err), /^USER_ERROR: Invalid field value\. — Check that field names/);
});

test('error parsing keeps the original message when there is no NetSuite body', () => {
	const { parseNetSuiteError } = require('../dist/nodes/NetSuite/utils.js');
	assert.equal(parseNetSuiteError(new Error('socket hang up')), 'socket hang up');
});
