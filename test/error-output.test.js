// Release 1.3.0, items 1.1 and 1.2: what a failed request reports.
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { makeExecuteContext, httpError } = require('./helpers');

const body = (details) => ({ title: 'Bad Request', status: 400, 'o:errorDetails': details });
const fieldError = body([
	{ detail: 'Invalid value for the field.', 'o:errorCode': 'INVALID_CONTENT', 'o:errorPath': 'item.items[1].quantity' },
	{ detail: 'Second problem.', 'o:errorCode': 'USER_ERROR' },
]);
const run = (params, responder, over = {}) => {
	const ctx = makeExecuteContext({ params: { requestOptions: { maxRetries: 2 }, ...params }, responder, ...over });
	return { ctx, done: new NetSuite().execute.call(ctx) };
};
const update = { resource: 'record', operation: 'update', recordType: 'salesOrder', recordId: '7', fields: { jsonFields: '{}' } };

test('describeNetSuiteError returns status, every code and the field NetSuite refused', () => {
	const info = u.describeNetSuiteError(httpError(400, fieldError));
	assert.equal(info.status, 400);
	assert.deepEqual(info.codes, ['INVALID_CONTENT', 'USER_ERROR']);
	assert.deepEqual(info.paths, ['item.items[1].quantity']);
	assert.equal(info.message, 'INVALID_CONTENT: Invalid value for the field. (field: item.items[1].quantity); USER_ERROR: Second problem.');
	assert.match(info.hint, /field names and values/);
});

test('a Restlet error keeps its code and does not get the record hint for 400 or 404', () => {
	const e = httpError(400, { error: { code: 'MY_SCRIPT_ERROR', message: 'Order is closed' } });
	const info = u.describeNetSuiteError(e, { restlet: true });
	assert.equal(info.message, 'MY_SCRIPT_ERROR: Order is closed');
	assert.deepEqual(info.codes, ['MY_SCRIPT_ERROR']);
	assert.equal(info.hint, undefined);
	assert.match(u.describeNetSuiteError(e).hint, /field names/);
	assert.match(u.describeNetSuiteError(httpError(403, {}), { restlet: true }).hint, /permission/);
});

test('an error with no NetSuite body keeps its message and has no status', () => {
	const info = u.describeNetSuiteError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
	assert.deepEqual(info, { message: 'socket hang up', codes: [], paths: [] });
});

test('v2: the node fails with a NodeApiError that has the status, the request and the field', async () => {
	const { done } = run(update, () => { throw httpError(400, fieldError); });
	await assert.rejects(done, (e) => {
		assert.equal(e.name, 'NodeApiError');
		assert.equal(e.httpCode, '400');
		assert.equal(e.context.itemIndex, 0);
		assert.match(e.message, /INVALID_CONTENT: .*\(field: item\.items\[1\]\.quantity\)/);
		assert.match(e.description, /field names and values/);
		assert.match(e.description, /Request: PATCH \/services\/rest\/record\/v1\/salesOrder\/7/);
		return true;
	});
});

test('v2: the error does not carry the request headers or body of the failed call', async () => {
	const { done } = run(update, () => {
		const e = httpError(400, fieldError);
		e.config = { headers: { Authorization: 'Bearer SECRET-TOKEN' }, data: '{"memo":"PRIVATE"}' };
		e.request = { _header: 'Authorization: Bearer SECRET-TOKEN' };
		throw e;
	});
	await assert.rejects(done, (e) => {
		const seen = new Set();
		const text = JSON.stringify(e, (k, v) => {
			if (v && typeof v === 'object') {
				if (seen.has(v)) return undefined;
				seen.add(v);
			}
			return v;
		}) + String(e.stack) + JSON.stringify(e.cause ?? null) + String(e.description);
		assert.doesNotMatch(text, /SECRET-TOKEN|PRIVATE/);
		return true;
	});
});

test('v2: the description tells how many times a retried request was sent; the query string is not shown', async () => {
	const { ctx, done } = run(
		{ resource: 'record', operation: 'getAll', recordType: 'customer', recordReturnAll: false, recordLimit: 5, listOptions: { q: 'email IS "private@example.com"' } },
		() => { throw httpError(429, body([{ detail: 'limit', 'o:errorCode': 'CONCURRENCY_LIMIT_EXCEEDED' }]), { 'retry-after': '0' }); },
	);
	await assert.rejects(done, (e) => {
		assert.equal(e.httpCode, '429');
		assert.match(e.description, /Request: GET \/services\/rest\/record\/v1\/customer Sent 3 times\./);
		assert.doesNotMatch(e.description + e.message, /private@example\.com/);
		return true;
	});
	assert.equal(ctx.calls.length, 3);
});

test('v2 Continue On Fail: the item has status, codes, paths, method, path and attempts as fields', async () => {
	const { done } = run(update, () => { throw httpError(400, fieldError); }, { continueOnFail: true });
	const [out] = await done;
	assert.deepEqual(out[0].json, {
		error: 'INVALID_CONTENT: Invalid value for the field. (field: item.items[1].quantity); USER_ERROR: Second problem. — Check that field names and values match NetSuite\'s expected format for this record type.',
		status: 400,
		codes: ['INVALID_CONTENT', 'USER_ERROR'],
		paths: ['item.items[1].quantity'],
		method: 'PATCH',
		path: '/services/rest/record/v1/salesOrder/7',
		attempts: 1,
	});
	assert.deepEqual(out[0].pairedItem, { item: 0 });
});

test('v1 keeps its output: a NodeOperationError, and { error } only with Continue On Fail', async () => {
	const v1 = { resource: 'record', operation: 'get', recordType: 'customer', recordId: '1' };
	let r = run(v1, () => { throw httpError(400, fieldError); }, { typeVersion: 1 });
	await assert.rejects(r.done, (e) => e.name === 'NodeOperationError');
	r = run(v1, () => { throw httpError(400, fieldError); }, { typeVersion: 1, continueOnFail: true });
	const [out] = await r.done;
	assert.deepEqual(Object.keys(out[0].json), ['error']);
});

test('a failure with no HTTP status stays a NodeOperationError', async () => {
	const { done } = run(update, () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); });
	await assert.rejects(done, (e) => e.name === 'NodeOperationError' && /socket hang up/.test(e.message));
});

test('1.3 each attempt writes one debug line: method, path, result, time; no query, headers or body', async () => {
	const lines = [];
	let n = 0;
	const ctx = makeExecuteContext({
		params: {
			resource: 'record', operation: 'getAll', recordType: 'customer', recordReturnAll: false, recordLimit: 5,
			listOptions: { q: 'email IS "private@example.com"' }, requestOptions: { maxRetries: 2 },
		},
		responder: () => {
			if (++n === 1) throw httpError(429, {}, { 'retry-after': '0' });
			return { items: [], hasMore: false };
		},
	});
	ctx.logger.debug = (m) => lines.push(m);
	await new NetSuite().execute.call(ctx);
	const mine = lines.filter((l) => l.startsWith('NetSuite GET'));
	assert.equal(mine.length, 2);
	assert.match(mine[0], /^NetSuite GET \/services\/rest\/record\/v1\/customer failed \(HTTP 429\) \d+ ms$/);
	assert.match(mine[1], /^NetSuite GET \/services\/rest\/record\/v1\/customer ok \d+ ms$/);
	assert.doesNotMatch(lines.join('\n'), /private@example\.com|Bearer/);
});
