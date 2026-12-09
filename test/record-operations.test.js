const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { makeExecuteContext } = require('./helpers');

const BASE = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest';

test('account ID is trimmed and normalised in every URL builder', () => {
	assert.equal(u.normalizeAccountId('  1234567_SB1 \n'), '1234567-sb1');
	assert.equal(u.buildSuiteTalkBaseUrl(' 1234567_SB1 '), BASE);
	assert.equal(
		u.buildRestletBaseUrl('1234567_SB1 '),
		'https://1234567-sb1.restlets.api.netsuite.com/app/site/hosting/restlet.nl',
	);
});

test('parseJsonInput accepts strings and already-parsed objects', () => {
	assert.deepEqual(u.parseJsonInput('{"a":1}', 'Fields'), { a: 1 });
	assert.deepEqual(u.parseJsonInput({ a: 1 }, 'Fields'), { a: 1 });
	assert.deepEqual(u.parseJsonInput('', 'Fields'), {});
	assert.deepEqual(u.parseJsonInput('   ', 'Fields'), {});
	assert.deepEqual(u.parseJsonInput(undefined, 'Fields'), {});
	assert.deepEqual(u.parseJsonInput('[1,2]', 'Body', { allowArray: true }), [1, 2]);
	assert.deepEqual(u.parseJsonInput([{ a: 1 }], 'Body', { allowArray: true }), [{ a: 1 }]);
	assert.throws(() => u.parseJsonInput('[1]', 'Fields'), /Fields must be a JSON object, not an array/);
	assert.throws(() => u.parseJsonInput('{bad', 'Fields'), /Invalid JSON in Fields: .*Value: \{bad/);
	assert.throws(() => u.parseJsonInput(42, 'Fields'), /must be a JSON object, got number/);
	assert.throws(() => u.parseJsonInput('"text"', 'Fields'), /got string/);
});

test('upsert path: v2 uses eid: with encoding, v1 keeps its historical form', () => {
	assert.equal(u.buildUpsertPath('customer', 'ABC 1/2', 2), 'customer/eid:ABC%201%2F2');
	assert.equal(u.buildUpsertPath('customer', 'ORD-1', 2), 'customer/eid:ORD-1');
	assert.equal(u.buildUpsertPath('customer', 'ORD-1', 1, 'externalid'), 'customer/externalid=ORD-1');
	assert.equal(u.encodeRecordRef('eid:A B'), 'eid:A%20B');
	assert.equal(u.encodeRecordRef('123'), '123');
});

test('write result takes the id from the Location header', () => {
	assert.equal(u.extractIdFromLocation(`${BASE}/record/v1/customer/647`), '647');
	assert.equal(u.extractIdFromLocation(`${BASE}/record/v1/customer/647/?x=1`), '647');
	assert.equal(u.extractIdFromLocation(`${BASE}/record/v1/customer/eid%3AABC`), 'eid:ABC');
	assert.equal(u.extractIdFromLocation(undefined), undefined);
	assert.deepEqual(
		u.buildWriteResult({ statusCode: 204, body: '', headers: { Location: `${BASE}/record/v1/customer/647` } }),
		{ success: true, id: '647', location: `${BASE}/record/v1/customer/647` },
	);
	assert.deepEqual(u.buildWriteResult({ statusCode: 204, body: '', headers: {} }, '12'), {
		success: true,
		id: '12',
		location: null,
	});
	assert.equal(u.getHeader({ location: ['a', 'b'] }, 'Location'), 'a');
});

test('page size: min(1000, limit), constant across pages', () => {
	assert.equal(u.pageSizeFor(true, 5), 1000);
	assert.equal(u.pageSizeFor(false, 50), 50);
	assert.equal(u.pageSizeFor(false, 2500), 1000);
	assert.equal(u.pageSizeFor(false, 0), 1);
});

const fakeTable = (total) => {
	const requests = [];
	const fetch = async (limit, offset) => {
		requests.push({ limit, offset });
		const items = [];
		for (let k = offset; k < Math.min(total, offset + limit); k++) items.push({ id: k });
		return { items, hasMore: offset + limit < total };
	};
	return { requests, fetch };
};

test('limit above 1000 pages in chunks of 1000 and trims to the limit', async () => {
	const t = fakeTable(5000);
	const r = await u.collectPages(t.fetch, { returnAll: false, limit: 2500 });
	assert.equal(r.items.length, 2500);
	assert.equal(r.truncated, false);
	assert.deepEqual(t.requests, [
		{ limit: 1000, offset: 0 },
		{ limit: 1000, offset: 1000 },
		{ limit: 1000, offset: 2000 },
	]);
});

test('small limit is one request; stops early when data runs out', async () => {
	let t = fakeTable(5000);
	let r = await u.collectPages(t.fetch, { returnAll: false, limit: 50 });
	assert.deepEqual(t.requests, [{ limit: 50, offset: 0 }]);
	assert.equal(r.items.length, 50);
	t = fakeTable(1200);
	r = await u.collectPages(t.fetch, { returnAll: false, limit: 3000 });
	assert.equal(r.items.length, 1200);
	assert.equal(t.requests.length, 2);
});

test('return all pages at 1000 and reports truncation at the page cap', async () => {
	let t = fakeTable(2500);
	let r = await u.collectPages(t.fetch, { returnAll: true, limit: 1 });
	assert.equal(r.items.length, 2500);
	assert.equal(r.truncated, false);
	t = fakeTable(5000);
	r = await u.collectPages(t.fetch, { returnAll: true, limit: 1, maxPages: 2 });
	assert.equal(r.items.length, 2000);
	assert.equal(r.truncated, true);
	t = fakeTable(2000);
	r = await u.collectPages(t.fetch, { returnAll: true, limit: 1, maxPages: 2 });
	assert.equal(r.truncated, false, 'exactly at the cap with no more data is not truncation');
});

// ---------------------------------------------------------------------------
// Node-level behaviour with a light mock
// ---------------------------------------------------------------------------

const recordParams = (extra) => ({
	resource: 'record',
	recordType: { mode: 'id', value: 'customer' },
	fields: { jsonFields: '{"companyname":"Acme"}' },
	...extra,
});

test('v2 create emits {success, id, location} from a 204 + Location, with pairedItem', async () => {
	const ctx = makeExecuteContext({
		params: recordParams({ operation: 'create' }),
		items: [{ json: {} }, { json: {} }],
		responder: (o, n) => ({ statusCode: 204, body: '', headers: { location: `${BASE}/record/v1/customer/${100 + n}` } }),
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls[0].method, 'POST');
	assert.equal(ctx.calls[0].returnFullResponse, true);
	assert.deepEqual(out.map((o) => o.json.id), ['101', '102']);
	assert.deepEqual(out.map((o) => o.pairedItem), [{ item: 0 }, { item: 1 }]);
	assert.equal(out[0].json.success, true);
});

test('v1 create keeps emitting nothing for an empty 204 body', async () => {
	const ctx = makeExecuteContext({
		typeVersion: 1,
		params: recordParams({ operation: 'create' }),
		responder: () => '',
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls[0].returnFullResponse, undefined);
	assert.deepEqual(out, []);
});

test('v2 update falls back to the given id; Return Full Record reads it back', async () => {
	const ctx = makeExecuteContext({
		params: recordParams({ operation: 'update', recordId: '55', writeOptions: { returnFullRecord: true } }),
		responder: (o) => (o.method === 'PATCH' ? { statusCode: 204, body: '', headers: {} } : { id: '55', companyname: 'Acme' }),
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls[1].method, 'GET');
	assert.equal(ctx.calls[1].url, `${BASE}/record/v1/customer/55`);
	assert.deepEqual(out[0].json, { id: '55', companyname: 'Acme' });
});

test('v2 upsert PUTs to eid:{value}; v1 keeps field=value', async () => {
	const v2 = makeExecuteContext({
		params: recordParams({ operation: 'upsert', externalIdValue: 'SO 1' }),
		responder: () => ({ statusCode: 204, body: '', headers: { location: `${BASE}/record/v1/customer/9` } }),
	});
	await new NetSuite().execute.call(v2);
	assert.equal(v2.calls[0].method, 'PUT');
	assert.equal(v2.calls[0].url, `${BASE}/record/v1/customer/eid:SO%201`);
	const v1 = makeExecuteContext({
		typeVersion: 1,
		params: recordParams({ operation: 'upsert', externalIdField: 'externalid', externalIdValue: 'SO1' }),
		responder: () => '',
	});
	await new NetSuite().execute.call(v1);
	assert.equal(v1.calls[0].url, `${BASE}/record/v1/customer/externalid=SO1`);
});

test('JSON fields given as an object (expression) are sent as-is; bad JSON names the item', async () => {
	const ok = makeExecuteContext({
		params: recordParams({ operation: 'create', fields: { jsonFields: { companyname: 'Obj' } } }),
		responder: () => ({ statusCode: 204, headers: {} }),
	});
	await new NetSuite().execute.call(ok);
	assert.deepEqual(ok.calls[0].body, { companyname: 'Obj' });

	const bad = makeExecuteContext({
		params: recordParams({ operation: 'create', fields: { jsonFields: '{oops' } }),
		items: [{ json: {} }, { json: {} }],
		responder: () => ({ statusCode: 204, headers: {} }),
		continueOnFail: true,
	});
	const [out] = await new NetSuite().execute.call(bad);
	assert.equal(out.length, 2);
	assert.match(out[0].json.error, /Invalid JSON in Fields/);
	assert.deepEqual(out[1].pairedItem, { item: 1 }, 'error items keep pairedItem');
});

test('v2 throws when the page cap truncates, unless Allow Truncated Results is on', async () => {
	const params = { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT id FROM customer', returnAll: true };
	const responder = (o) => ({ items: Array.from({ length: 1000 }, (_, k) => ({ id: o.qs.offset + k })), hasMore: true });
	const strict = makeExecuteContext({ params, responder });
	await assert.rejects(() => new NetSuite().execute.call(strict), /safety limit/);
	const lenient = makeExecuteContext({ params: { ...params, suiteqlOptions: { allowTruncated: true } }, responder });
	const [out] = await new NetSuite().execute.call(lenient);
	assert.equal(out.length, u.MAX_PAGES * 1000);
	assert.equal(lenient.hints.length, 1);
	assert.equal(lenient.hints[0].type, 'warning');
});
