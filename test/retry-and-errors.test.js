const test = require('node:test');
const assert = require('node:assert/strict');
const { NodeApiError } = require('n8n-workflow');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { makeExecuteContext, httpError } = require('./helpers');

const node = { name: 'NetSuite', type: 'netSuite', typeVersion: 2, position: [0, 0], parameters: {} };
const nsBody = (code, detail = 'x') => ({
	type: 'https://www.rfc-editor.org/rfc/rfc9110.html#section-15.5.1',
	title: 'Bad Request',
	status: 400,
	'o:errorDetails': [{ detail, 'o:errorCode': code }],
});
// What n8n's httpRequestWithAuthentication actually throws: NodeApiError around an axios-style error
const wrapped = (status, data, headers) => new NodeApiError(node, Object.assign(httpError(status, data, headers), { isAxiosError: true }));

test('status and body are found in every error shape n8n produces', () => {
	const body = nsBody('INVALID_FLD', 'Field foo not found');
	const shapes = [
		httpError(400, body),
		{ message: 'x', cause: { response: { status: 400, data: body } } },
		{ message: 'x', httpCode: '400', context: { data: body } },
		{ message: 'x', httpCode: '400', description: JSON.stringify(body) },
		{ message: 'x', statusCode: 400, response: { data: JSON.stringify(body) } },
		wrapped(400, body),
	];
	for (const shape of shapes) {
		assert.equal(u.extractStatusCode(shape), 400);
		assert.deepEqual(u.extractErrorBody(shape)['o:errorDetails'][0]['o:errorCode'], 'INVALID_FLD');
		assert.match(u.parseNetSuiteError(shape), /^INVALID_FLD: Field foo not found — Check that field names/);
	}
});

test('error parser tolerates non-JSON and odd values; no marketing text', () => {
	assert.equal(u.parseNetSuiteError(new Error('boom')), 'boom');
	assert.equal(u.parseNetSuiteError({ message: 'm', description: 'not json' }), 'm');
	assert.equal(u.parseNetSuiteError({ message: 'm', description: { nested: true } }), 'm');
	assert.equal(u.extractStatusCode({ httpCode: 'ECONNRESET' }), undefined);
	const unauthorized = u.parseNetSuiteError(httpError(401, { title: 'Unauthorized', detail: 'Invalid login attempt.' }));
	assert.match(unauthorized, /^Unauthorized: Invalid login attempt\. — Authentication failed\./);
	const forbidden = u.parseNetSuiteError({ message: 'Forbidden', httpCode: '403' });
	assert.match(forbidden, /missing a permission/);
	for (const msg of [unauthorized, forbidden]) assert.doesNotMatch(msg, /invoqtech|visit/i);
});

test('Retry-After is parsed as seconds or an HTTP date', () => {
	assert.equal(u.parseRetryAfter('3'), 3000);
	assert.equal(u.parseRetryAfter('1.5'), 1500);
	const now = Date.parse('2026-12-04T10:00:00Z');
	assert.equal(u.parseRetryAfter('Fri, 04 Dec 2026 10:00:07 GMT', now), 7000);
	assert.equal(u.parseRetryAfter('soon'), undefined);
	assert.equal(u.parseRetryAfter(undefined), undefined);
});

test('back-off doubles from 1 s with jitter and is capped at 30 s', () => {
	assert.equal(u.backoffDelay(0, () => 0), 500);
	assert.equal(u.backoffDelay(0, () => 1), 1000);
	assert.equal(u.backoffDelay(3, () => 1), 8000);
	assert.equal(u.backoffDelay(10, () => 1), 30000);
	assert.equal(u.backoffDelay(10, () => 0), 15000);
});

test('which failures are retried, and for which requests', () => {
	const d = (error, idempotent) => u.getRetryDecision(error, { idempotent, attempt: 0, random: () => 1 });
	// 429 and concurrency errors: always, even for a create POST
	assert.equal(d(httpError(429, {}), false).retry, true);
	assert.equal(d(wrapped(429, {}), false).retry, true);
	assert.equal(d(httpError(400, nsBody('CONCURRENCY_LIMIT_EXCEEDED')), false).retry, true);
	assert.equal(d(wrapped(400, nsBody('REQUEST_LIMIT_EXCEEDED')), false).retry, true);
	assert.equal(d(httpError(400, { error: { code: 'SSS_REQUEST_LIMIT_EXCEEDED', message: 'x' } }), false).retry, true);
	// The code in the text of another failure is not a concurrency rejection: the request ran
	assert.equal(d(httpError(500, { error: { code: 'UNEXPECTED_ERROR', message: 'https.post failed: SSS_REQUEST_LIMIT_EXCEEDED' } }), false).retry, false);
	assert.equal(d(httpError(500, nsBody('REQUEST_LIMIT_EXCEEDED')), false).retry, false);
	assert.equal(d(httpError(400, nsBody('USER_ERROR', 'see CONCURRENCY_LIMIT_EXCEEDED in the docs')), false).retry, false);
	// 5xx gateway errors and network errors: idempotent only
	for (const status of [502, 503, 504]) {
		assert.equal(d(httpError(status, ''), true).retry, true, `${status} idempotent`);
		assert.equal(d(httpError(status, ''), false).retry, false, `${status} create POST`);
	}
	const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
	assert.equal(d(reset, true).retry, true);
	assert.equal(d(reset, false).retry, false);
	assert.equal(d({ message: 'x', cause: { code: 'ETIMEDOUT' } }, true).retry, true);
	assert.equal(d({ message: 'x', code: 'ERR_CANCELED' }, true).retry, false, 'aborts are not retried');
	// never: 500, 400, 401, 404
	for (const status of [400, 401, 404, 500]) assert.equal(d(httpError(status, {}), true).retry, false);
	// Retry-After wins over back-off; absurd values are not waited for
	assert.equal(d(httpError(429, {}, { 'retry-after': '2' }), false).delayMs, 2000);
	assert.equal(d(httpError(429, {}, { 'Retry-After': '2' }), false).delayMs, 2000);
	assert.equal(d(httpError(429, {}, { 'retry-after': '3600' }), false).retry, false);
	assert.equal(d(httpError(429, {}), false).delayMs, 1000);
});

test('idempotent methods', () => {
	for (const m of ['GET', 'put', 'DELETE']) assert.equal(u.isIdempotentMethod(m), true, m);
	for (const m of ['POST', 'PATCH']) assert.equal(u.isIdempotentMethod(m), false, m);
});

test('requestWithRetry retries up to maxRetries and sleeps the decided delay', async () => {
	const sleeps = [];
	let n = 0;
	const result = await u.requestWithRetry(
		async () => {
			n++;
			if (n < 3) throw httpError(429, {}, { 'retry-after': '1' });
			return 'ok';
		},
		{ maxRetries: 4, sleep: async (ms) => sleeps.push(ms) },
	);
	assert.equal(result, 'ok');
	assert.equal(n, 3);
	assert.deepEqual(sleeps, [1000, 1000]);

	n = 0;
	await assert.rejects(
		() => u.requestWithRetry(async () => { n++; throw httpError(429, {}); }, { maxRetries: 4, sleep: async () => {}, random: () => 0 }),
		/429/,
	);
	assert.equal(n, 5, 'five attempts in total by default');

	n = 0;
	await assert.rejects(() => u.requestWithRetry(async () => { n++; throw httpError(429, {}); }, { maxRetries: 0, sleep: async () => {} }));
	assert.equal(n, 1, '0 disables retries');

	n = 0;
	await assert.rejects(() =>
		u.requestWithRetry(async () => { n++; throw httpError(503, ''); }, { idempotent: false, sleep: async () => {} }),
	);
	assert.equal(n, 1, 'non-idempotent request is not retried on 503');
});

test('SuiteQL type conversion is exact and predictable', () => {
	const c = u.convertSuiteQlValue;
	assert.equal(c('T'), true);
	assert.equal(c('F'), false);
	assert.equal(c('t'), 't');
	assert.equal(c('TRUE'), 'TRUE');
	assert.equal(c('42'), 42);
	assert.equal(c('-7'), -7);
	assert.equal(c('0'), 0);
	assert.equal(c('12.50'), 12.5);
	assert.equal(c('0012'), '0012', 'leading zeros stay strings (codes, zip codes)');
	assert.equal(c('1e5'), '1e5');
	assert.equal(c('1,000'), '1,000');
	assert.equal(c(' 5'), ' 5');
	assert.equal(c('9007199254740993'), '9007199254740993', 'beyond MAX_SAFE_INTEGER stays a string');
	assert.equal(c('9007199254740991'), 9007199254740991);
	assert.equal(c('0.12345678901234567890'), '0.12345678901234567890', 'precision loss stays a string');
	assert.equal(c(null), null);
	assert.deepEqual(
		u.shapeSuiteQlRow({ id: '5', isinactive: 'F', links: [], name: 'A' }, { stripLinks: true, convertTypes: true }),
		{ id: 5, isinactive: false, name: 'A' },
	);
	assert.deepEqual(
		u.shapeSuiteQlRow({ id: '5', links: [] }, { stripLinks: true, convertTypes: false }),
		{ id: '5' },
	);
});

// ---------------------------------------------------------------------------
// Node wiring
// ---------------------------------------------------------------------------

const BASE = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest';
const fastRetries = { requestOptions: { maxRetries: 2 } };

test('create without External ID is a POST that is never retried on 503', async () => {
	let n = 0;
	const ctx = makeExecuteContext({
		params: { resource: 'record', operation: 'create', recordType: 'salesOrder', fields: { jsonFields: '{}' }, ...fastRetries },
		responder: () => {
			n++;
			throw httpError(503, 'Service Unavailable');
		},
	});
	await assert.rejects(() => new NetSuite().execute.call(ctx));
	assert.equal(n, 1);
	assert.equal(ctx.calls[0].method, 'POST');
});

test('create with External ID checks that it is new, then PUTs to eid: and retries a 503', async () => {
	const ctx = makeExecuteContext({
		params: {
			resource: 'record',
			operation: 'create',
			recordType: 'salesOrder',
			externalId: 'SHOP-1001',
			fields: { jsonFields: '{"entity":{"id":"5"}}' },
			requestOptions: { maxRetries: 1 },
		},
		responder: (options, n) => {
			if (n === 1) throw httpError(404, nsBody('NONEXISTENT_ID'));
			if (n === 2) throw Object.assign(httpError(503, ''), { response: { status: 503, data: '', headers: { 'retry-after': '0' } } });
			return { statusCode: 204, body: '', headers: { location: `${BASE}/record/v1/salesOrder/777` } };
		},
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.method), ['GET', 'PUT', 'PUT']);
	assert.equal(ctx.calls[1].url, `${BASE}/record/v1/salesOrder/eid:SHOP-1001`);
	assert.deepEqual(out[0].json, { success: true, id: '777', location: `${BASE}/record/v1/salesOrder/777` });
});

test('SuiteQL v2 strips links and converts types only when asked; v1 untouched', async () => {
	const responder = () => ({ items: [{ id: '1', isinactive: 'F', links: [] }], hasMore: false });
	const params = { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT 1', returnAll: false, limit: 10 };
	let ctx = makeExecuteContext({ params, responder });
	let [out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(out[0].json, { id: '1', isinactive: 'F' });
	ctx = makeExecuteContext({ params: { ...params, suiteqlOptions: { convertTypes: true } }, responder });
	[out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(out[0].json, { id: 1, isinactive: false });
	ctx = makeExecuteContext({ typeVersion: 1, params, responder });
	[out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(out[0].json, { id: '1', isinactive: 'F', links: [] });
});

test('Restlet v2 accepts string script and deploy IDs', async () => {
	const ctx = makeExecuteContext({
		params: { resource: 'restlet', operation: 'post', scriptId: ' customscript_x ', deployId: 'customdeploy_x', restletBody: { a: 1 }, restletParams: {} },
		responder: () => ({ ok: true }),
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(ctx.calls[0].qs, { script: 'customscript_x', deploy: 'customdeploy_x' });
	assert.deepEqual(ctx.calls[0].body, { a: 1 });
	assert.deepEqual(out[0], { json: { ok: true }, pairedItem: { item: 0 } });
});

test('Restlet POST is not retried on 502; Restlet GET is', async () => {
	for (const [operation, expected] of [['post', 1], ['get', 2]]) {
		let n = 0;
		const ctx = makeExecuteContext({
			params: { resource: 'restlet', operation, scriptId: '1', deployId: '1', restletBody: '{}', restletParams: {}, requestOptions: { maxRetries: 1 } },
			responder: () => {
				n++;
				throw httpError(502, '', { 'retry-after': '0' });
			},
		});
		await assert.rejects(() => new NetSuite().execute.call(ctx));
		assert.equal(n, expected, operation);
	}
});
