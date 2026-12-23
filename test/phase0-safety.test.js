// Release 1.2.1: one test for each data-safety correction.
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { NetSuiteTrigger } = require('../dist/nodes/NetSuite/NetSuiteTrigger.node.js');
const { makeExecuteContext, httpError } = require('./helpers');
const { pollContext } = require('./helpers/context');

const BASE = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest';
const nsBody = (code, detail = 'x') => ({ title: 'Error', 'o:errorDetails': [{ detail, 'o:errorCode': code }] });
const created = (id) => ({ statusCode: 204, body: '', headers: { location: `${BASE}/record/v1/salesOrder/${id}` } });
const WM = u.WM_COLUMN;
const ID = u.WM_ID_COLUMN;
const row = (id, wm) => ({ id, [ID]: id, [WM]: wm });
const triggerQuery = (over = {}) =>
	u.buildTriggerQuery({
		recordType: 'customer', event: 'createdOrUpdated', fields: '*', dateCreatedField: 'datecreated',
		dateModifiedField: 'lastmodifieddate', additionalFilters: '', watermark: '2026-12-01 10:00:00', typeVersion: 2, ...over,
	});
const poll = async (opts) => {
	const h = pollContext({ typeVersion: 2, ...opts });
	const out = await new NetSuiteTrigger().poll.call(h.ctx);
	return { ...h, out, json: out ? out[0].map((i) => i.json) : null };
};
const pollParams = (over = {}) => ({ recordType: 'customer', event: 'createdOrUpdated', returnFields: '*', options: {}, ...over });

// --- 0.1 / 0.2 ---------------------------------------------------------------

test('0.1 trigger query leaves rows newer than "NetSuite now minus settle time" for the next poll', () => {
	assert.match(triggerQuery({ settleSeconds: 30 }), /t\.lastmodifieddate >= TO_DATE\([^)]+\) AND t\.lastmodifieddate <= CURRENT_DATE - 30\/86400 ORDER BY/);
	assert.doesNotMatch(triggerQuery({ settleSeconds: 0 }), /CURRENT_DATE/);
	assert.doesNotMatch(triggerQuery({}), /CURRENT_DATE/);
	// Also with a cursor (page 2 and later) and for deletions
	assert.match(triggerQuery({ settleSeconds: 45, after: { watermark: '2026-12-01 10:00:05', id: '7' } }), /AND t\.lastmodifieddate <= CURRENT_DATE - 45\/86400/);
	assert.match(
		u.buildDeletedRecordQuery({ recordType: 'customer', fields: '*', additionalFilters: '', watermark: '2026-12-01 10:00:00', settleSeconds: 30 }),
		// deleteddate is on the server clock, not the session clock (measured in a sandbox)
		/t\.deleteddate <= SYSDATE - 30\/86400/,
	);
});

test('0.1 a scheduled v2 poll uses the settle time (default 30 s, option overrides); a manual test and v1 do not', async () => {
	const state = () => ({ trigger: { watermark: '2026-12-01 10:00:00', boundaryIds: [] } });
	const one = [{ items: [], hasMore: false }];
	let r = await poll({ params: pollParams(), staticData: state(), responses: one });
	assert.match(r.calls[0].body.q, /<= CURRENT_DATE - 30\/86400/);
	r = await poll({ params: pollParams({ options: { settleSeconds: 120 } }), staticData: state(), responses: one });
	assert.match(r.calls[0].body.q, /<= CURRENT_DATE - 120\/86400/);
	r = await poll({ params: pollParams({ options: { settleSeconds: 0 } }), staticData: state(), responses: one });
	assert.doesNotMatch(r.calls[0].body.q, /CURRENT_DATE/);
	r = await poll({ params: pollParams(), staticData: state(), responses: one, mode: 'manual' });
	assert.doesNotMatch(r.calls[0].body.q, /CURRENT_DATE/);
	r = await poll({ params: pollParams(), staticData: state(), responses: one, typeVersion: 1 });
	assert.doesNotMatch(r.calls[0].body.q, /CURRENT_DATE/);
});

test('0.1 simulation: a record that commits late is delivered, not lost', () => {
	// Record A is stamped 10:00:00 and becomes visible at 10:00:08. Record B is stamped and visible at 10:00:03.
	const records = [
		{ id: 'A', wm: '2026-12-01 10:00:00', visibleAt: '2026-12-01 10:00:08' },
		{ id: 'B', wm: '2026-12-01 10:00:03', visibleAt: '2026-12-01 10:00:03' },
	];
	const minus = (ts, s) => new Date(Date.parse(ts.replace(' ', 'T') + 'Z') - s * 1000).toISOString().slice(0, 19).replace('T', ' ');
	const run = (settle) => {
		let state = { watermark: '2026-12-01 09:59:00', boundaryIds: [] };
		const got = [];
		for (const now of ['2026-12-01 10:00:05', '2026-12-01 10:00:40', '2026-12-01 10:01:10']) {
			const rows = records
				.filter((r) => r.visibleAt <= now && r.wm >= state.watermark && r.wm <= minus(now, settle))
				.sort((a, b) => (a.wm < b.wm ? -1 : 1))
				.map((r) => row(r.id, r.wm));
			const { items, next } = u.applyWatermark(rows, state);
			got.push(...items.map((i) => i.id));
			state = next;
		}
		return got.sort();
	};
	assert.deepEqual(run(0), ['B'], 'without a settle time record A is lost: this is the defect');
	assert.deepEqual(run(30), ['A', 'B']);
});

// --- 0.3 ---------------------------------------------------------------------

test('0.3 trigger state of other settings is not used: a changed record type takes a new baseline', async () => {
	const staticData = { trigger: { watermark: '2026-09-01 08:00:00', boundaryIds: ['5'], key: 'customer||createdorupdated|lastmodifieddate' } };
	const r = await poll({
		params: pollParams({ recordType: 'vendor' }),
		staticData,
		responses: [{ items: [{ [WM]: '2026-12-01 10:00:00' }] }],
	});
	assert.equal(r.out, null, 'nothing is emitted: three months of vendors are not replayed');
	assert.equal(r.calls.length, 1);
	assert.match(r.calls[0].body.q, /MAX\(lastmodifieddate\).*FROM vendor/);
	assert.deepEqual(staticData.trigger, { watermark: '2026-12-01 10:00:00', boundaryIds: [], key: 'vendor||createdorupdated|lastmodifieddate' });
});

test('0.3 a changed event also takes a new baseline; unchanged settings continue', () => {
	const key = (over = {}) => u.triggerStateKey({ table: 'customer', event: 'updated', watermarkField: 'lastmodifieddate', ...over });
	const state = { watermark: '2026-12-01 10:00:00', boundaryIds: [], key: key() };
	assert.equal(u.usableTriggerState(state, key()), state);
	assert.equal(u.usableTriggerState(state, key({ event: 'created', watermarkField: 'datecreated' })), undefined);
	assert.equal(u.usableTriggerState(state, key({ table: 'transaction', typeCode: 'SalesOrd' })), undefined);
	assert.equal(u.usableTriggerState(undefined, key()), undefined);
	assert.equal(u.usableTriggerState({ watermark: '', boundaryIds: [] }, key()), undefined);
	// State saved by 1.2.0 and earlier has no key: it continues (no events lost by the upgrade)
	const old = { watermark: '2026-12-01 10:00:00', boundaryIds: [] };
	assert.equal(u.usableTriggerState(old, key()), old);
});

// --- 0.4 ---------------------------------------------------------------------

test('0.4 v2 puts Additional Filters in parentheses so an OR cannot escape the watermark', () => {
	assert.match(triggerQuery({ additionalFilters: 'AND t.subsidiary = 1 OR t.subsidiary = 2' }), /AND \(t\.subsidiary = 1 OR t\.subsidiary = 2\) ORDER BY/);
	assert.match(triggerQuery({ additionalFilters: 't.subsidiary = 1' }), /AND \(t\.subsidiary = 1\) ORDER BY/);
	assert.match(triggerQuery({ additionalFilters: '  and (a = 1)  ' }), /AND \(\(a = 1\)\) ORDER BY/);
	assert.doesNotMatch(triggerQuery({ additionalFilters: '   ' }), /\(\)/);
	// v1 is unchanged
	assert.match(triggerQuery({ typeVersion: 1, additionalFilters: 'AND a = 1 OR b = 2' }), /AND a = 1 OR b = 2 ORDER BY/);
	assert.match(
		u.buildDeletedRecordQuery({ recordType: 'customer', fields: '*', additionalFilters: 'AND a = 1 OR b = 2', watermark: '2026-12-01 10:00:00' }),
		/AND \(a = 1 OR b = 2\) ORDER BY/,
	);
});

test('0.4 a row older than the watermark is never delivered again', () => {
	const state = { watermark: '2026-12-01 10:00:00', boundaryIds: [], key: 'k' };
	const { items, next } = u.applyWatermark([row('1', '2026-11-01 08:00:00'), row('2', '2026-12-01 10:00:01')], state);
	assert.deepEqual(items.map((i) => i.id), ['2']);
	assert.deepEqual(next, { watermark: '2026-12-01 10:00:01', boundaryIds: ['2'], key: 'k' });
});

// --- 0.5 ---------------------------------------------------------------------

test('0.5 an upsert with lines is repeatable only when the sublist is replaced', () => {
	const lines = { entity: { id: '5' }, item: { items: [{ item: { id: '9' }, quantity: 1 }] } };
	assert.equal(u.isRepeatableUpsert({ companyName: 'A' }, ''), true);
	assert.equal(u.isRepeatableUpsert(lines, ''), false);
	assert.equal(u.isRepeatableUpsert(lines, 'item'), true);
	assert.equal(u.isRepeatableUpsert(lines, ' Item , expense'), true);
	assert.equal(u.isRepeatableUpsert({ ...lines, expense: { items: [{}] } }, 'item'), false);
	assert.equal(u.isRepeatableUpsert({ item: { items: [] } }, ''), true);
	assert.equal(u.isRepeatableUpsert(undefined, ''), true);
});

const upsertParams = (body, writeOptions = {}) => ({
	resource: 'record', operation: 'upsert', recordType: 'salesOrder', externalIdValue: 'SHOP-1',
	fields: { jsonFields: JSON.stringify(body) }, writeOptions, requestOptions: { maxRetries: 2 },
});
const gatewayTimeout = () => Object.assign(httpError(504, ''), { response: { status: 504, data: '', headers: { 'retry-after': '0' } } });

test('0.5 Create or Update with lines is not sent again after a 504: the lines would be added twice', async () => {
	const body = { entity: { id: '5' }, item: { items: [{ item: { id: '9' }, quantity: 1 }] } };
	let ctx = makeExecuteContext({ params: upsertParams(body), responder: () => { throw gatewayTimeout(); } });
	await assert.rejects(() => new NetSuite().execute.call(ctx));
	assert.equal(ctx.calls.length, 1);

	// With Replace Sublists the second PUT gives the same record: it is retried
	ctx = makeExecuteContext({
		params: upsertParams(body, { replaceSublists: 'item' }),
		responder: (o, n) => { if (n === 1) throw gatewayTimeout(); return created('8'); },
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls.length, 2);
	assert.equal(out[0].json.id, '8');

	// A 429 is a refusal before processing: always retried
	ctx = makeExecuteContext({
		params: upsertParams(body),
		responder: (o, n) => { if (n === 1) throw httpError(429, nsBody('CONCURRENCY_LIMIT_EXCEEDED'), { 'retry-after': '0' }); return created('8'); },
	});
	await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls.length, 2);
});

// --- 0.6 ---------------------------------------------------------------------

const createParams = (body, over = {}) => ({
	resource: 'record', operation: 'create', recordType: 'salesOrder', externalId: 'SHOP-1',
	fields: { jsonFields: JSON.stringify(body) }, requestOptions: { maxRetries: 2 }, ...over,
});

test('0.6 Create with an External ID that exists fails and changes nothing', async () => {
	const ctx = makeExecuteContext({ params: createParams({ memo: 'x' }), responder: () => ({ id: '4711' }) });
	await assert.rejects(() => new NetSuite().execute.call(ctx), /already exists \(internal ID 4711\)\. Nothing was changed/);
	assert.equal(ctx.calls.length, 1);
	assert.equal(ctx.calls[0].method, 'GET');
	assert.equal(ctx.calls[0].url, `${BASE}/record/v1/salesOrder/eid:SHOP-1`);
});

test('0.6 the existence check fails closed: an error other than 404 stops the create', async () => {
	const ctx = makeExecuteContext({ params: createParams({ memo: 'x' }), responder: () => { throw httpError(403, nsBody('INSUFFICIENT_PERMISSION')); } });
	await assert.rejects(() => new NetSuite().execute.call(ctx));
	assert.equal(ctx.calls.length, 1, 'no PUT was sent');
});

test('0.5 Create with lines: after a 504 the external ID tells that NetSuite created the record', async () => {
	const body = { entity: { id: '5' }, item: { items: [{ item: { id: '9' } }] } };
	let ctx = makeExecuteContext({
		params: createParams(body),
		responder: (o, n) => {
			if (n === 1) throw httpError(404, nsBody('NONEXISTENT_ID'));
			if (n === 2) throw gatewayTimeout();
			return { id: '900' };
		},
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.method), ['GET', 'PUT', 'GET'], 'the PUT is sent one time only');
	assert.equal(out[0].json.success, true);
	assert.equal(out[0].json.id, '900');

	// Not created: the original failure is reported, and still only one PUT
	ctx = makeExecuteContext({
		params: createParams(body),
		responder: (o, n) => { if (n === 2) throw gatewayTimeout(); throw httpError(404, nsBody('NONEXISTENT_ID')); },
	});
	await assert.rejects(() => new NetSuite().execute.call(ctx));
	assert.deepEqual(ctx.calls.map((c) => c.method), ['GET', 'PUT', 'GET']);
});

// --- 0.7 ---------------------------------------------------------------------

test('0.7 a write that passed is not reported as failed when the read after it fails', async () => {
	const ctx = makeExecuteContext({
		params: {
			resource: 'record', operation: 'create', recordType: 'salesOrder',
			fields: { jsonFields: '{}' }, writeOptions: { returnFullRecord: true }, requestOptions: { maxRetries: 0 },
		},
		responder: (o, n) => { if (n === 1) return created('55'); throw httpError(403, nsBody('INSUFFICIENT_PERMISSION', 'no view')); },
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(out[0].json.success, true);
	assert.equal(out[0].json.id, '55');
	assert.match(out[0].json.warning, /The record was written, but the read after it failed: INSUFFICIENT_PERMISSION/);
	assert.equal(ctx.hints.length, 1);
});

test('0.7 the same for Transform', async () => {
	const ctx = makeExecuteContext({
		params: {
			resource: 'record', operation: 'transform', recordType: 'salesOrder', recordId: '1', targetRecordType: 'invoice',
			fields: { jsonFields: '{}' }, transformOptions: { returnFullRecord: true }, requestOptions: { maxRetries: 0 },
		},
		responder: (o, n) => { if (n === 1) return { statusCode: 204, headers: { location: `${BASE}/record/v1/invoice/77` } }; throw httpError(404, nsBody('NONEXISTENT_ID')); },
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(out[0].json.id, '77');
	assert.ok(out[0].json.warning);
});

// --- 0.8 ---------------------------------------------------------------------

test('0.8 a Restlet POST that failed with the limit code in its text is not sent again', async () => {
	const ctx = makeExecuteContext({
		params: {
			resource: 'restlet', operation: 'post', scriptId: '10', deployId: '1',
			body: '{"a":1}', requestOptions: { maxRetries: 3 },
		},
		responder: () => { throw httpError(500, { error: { code: 'UNEXPECTED_ERROR', message: 'record 5 created; https.post: SSS_REQUEST_LIMIT_EXCEEDED' } }); },
	});
	await assert.rejects(() => new NetSuite().execute.call(ctx));
	assert.equal(ctx.calls.length, 1);
});

// --- 0.9 ---------------------------------------------------------------------

test('0.9 the error log line has the message only, never the error object', async () => {
	const logged = [];
	const ctx = makeExecuteContext({
		params: { resource: 'record', operation: 'get', recordType: 'customer', recordId: '1', requestOptions: { maxRetries: 0 } },
		responder: () => {
			const e = httpError(400, nsBody('USER_ERROR', 'bad'));
			e.config = { headers: { Authorization: 'Bearer SECRET-TOKEN' }, data: '{"creditCard":"x"}' };
			throw e;
		},
	});
	ctx.logger.error = (...args) => logged.push(args);
	await assert.rejects(() => new NetSuite().execute.call(ctx));
	assert.equal(logged.length, 1);
	assert.equal(logged[0].length, 1, 'no second argument with the error object');
	assert.doesNotMatch(JSON.stringify(logged), /SECRET-TOKEN|creditCard/);
});

// --- 0.10 --------------------------------------------------------------------

test('0.10 a record type that would change the URL is refused before any request', async () => {
	for (const recordType of ['salesOrder/1/!transform/invoice?x=', '../auth', 'customer?fields=x', 'customer#', 'a b', '']) {
		const ctx = makeExecuteContext({
			params: { resource: 'record', operation: 'delete', recordType, recordId: '1' },
			responder: () => ({}),
		});
		await assert.rejects(() => new NetSuite().execute.call(ctx), /Record Type is not valid/, recordType);
		assert.equal(ctx.calls.length, 0);
	}
	const ctx = makeExecuteContext({
		params: { resource: 'record', operation: 'transform', recordType: 'salesOrder', recordId: '1', targetRecordType: 'invoice/../x', fields: { jsonFields: '{}' } },
		responder: () => ({}),
	});
	await assert.rejects(() => new NetSuite().execute.call(ctx), /Target Record Type is not valid/);
	assert.equal(ctx.calls.length, 0);
	assert.equal(u.assertIdentifier(' customrecord_my_type ', 'Record Type'), 'customrecord_my_type');
});

test('0.10 v1 refuses a record ID that would change the URL; the trigger refuses a record type that is not a name', async () => {
	const ctx = makeExecuteContext({
		typeVersion: 1,
		params: { resource: 'record', operation: 'get', recordType: 'customer', recordId: '1/../../x?y=1' },
		responder: () => ({}),
	});
	await assert.rejects(() => new NetSuite().execute.call(ctx), /Record ID is not valid/);
	assert.equal(ctx.calls.length, 0);
	await assert.rejects(
		() => poll({ params: pollParams({ recordType: 'customer t WHERE 1=1 --' }), responses: [] }),
		/Record Type is not valid/,
	);
});

test('0.10 an account ID that is not a host name label is refused', () => {
	for (const bad of ['evil.example/x#', 'a.b', '123/456', '', '   ', '-abc', 'a--b']) {
		assert.throws(() => u.buildSuiteTalkBaseUrl(bad), /Account ID is not valid/, bad);
		assert.throws(() => u.buildRestletBaseUrl(bad), /Account ID is not valid/, bad);
	}
	assert.equal(u.buildSuiteTalkBaseUrl('TSTDRV1234567'), 'https://tstdrv1234567.suitetalk.api.netsuite.com/services/rest');
	assert.equal(u.buildSuiteTalkBaseUrl('1234567_SB1'), BASE);
});

// --- 0.11 --------------------------------------------------------------------

test('0.11 each request has a timeout and carries the cancel signal', async () => {
	const controller = new AbortController();
	const ctx = makeExecuteContext({
		params: { resource: 'record', operation: 'get', recordType: 'customer', recordId: '1' },
		responder: () => ({ id: '1' }),
	});
	ctx.getExecutionCancelSignal = () => controller.signal;
	await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls[0].timeout, u.DEFAULT_REQUEST_TIMEOUT_MS);
	assert.equal(ctx.calls[0].abortSignal, controller.signal);
});

test('0.11 a stopped execution ends the retry wait and sends nothing more', async () => {
	const controller = new AbortController();
	let sent = 0;
	const run = u.requestWithRetry(
		async () => {
			sent++;
			throw httpError(429, {}, { 'retry-after': '120' });
		},
		// A wait that never ends by itself: only the cancel signal can end it
		{ maxRetries: 4, idempotent: false, signal: controller.signal, sleep: () => new Promise(() => {}) },
	);
	setTimeout(() => controller.abort(), 20);
	await assert.rejects(run, (e) => e instanceof u.ExecutionCancelledError);
	assert.equal(sent, 1);

	// Already stopped: not even the first request is sent
	sent = 0;
	await assert.rejects(u.requestWithRetry(async () => { sent++; }, { signal: controller.signal }), /stopped/);
	assert.equal(sent, 0);
});
