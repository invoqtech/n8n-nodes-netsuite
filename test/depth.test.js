const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { NetSuiteTrigger } = require('../dist/nodes/NetSuite/NetSuiteTrigger.node.js');
const { makeExecuteContext } = require('./helpers');

const BASE = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest';

test('write options map to replace= and replaceSelectedFields=true', () => {
	assert.deepEqual(u.buildWriteQs({}), {});
	assert.deepEqual(u.buildWriteQs({ replaceSublists: ' item , addressbook ,', replaceSelectedFields: true }), {
		replace: 'item,addressbook',
		replaceSelectedFields: 'true',
	});
});

test('transform path', () => {
	assert.equal(u.buildTransformPath('salesOrder', '42', 'itemFulfillment'), 'salesOrder/42/!transform/itemFulfillment');
});

test('Get Many passes q, pages, and fetches full records through the helper', async () => {
	const ctx = makeExecuteContext({
		params: {
			resource: 'record',
			operation: 'getAll',
			recordType: 'customer',
			recordReturnAll: false,
			recordLimit: 2,
			listOptions: { q: 'email START_WITH "a"', fetchFullRecords: true },
		},
		responder: (o) =>
			o.url.endsWith('/record/v1/customer')
				? { items: [{ id: '1', links: [] }, { id: '2', links: [] }], hasMore: true }
				: { id: o.url.split('/').pop(), companyname: 'C' },
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.deepEqual(ctx.calls[0].qs, { limit: 2, offset: 0, q: 'email START_WITH "a"' });
	assert.deepEqual(ctx.calls.slice(1).map((c) => c.url), [`${BASE}/record/v1/customer/1`, `${BASE}/record/v1/customer/2`]);
	assert.deepEqual(out.map((o) => o.json.companyname), ['C', 'C']);
});

test('Transform POSTs to !transform and returns the new id from Location', async () => {
	const ctx = makeExecuteContext({
		params: {
			resource: 'record',
			operation: 'transform',
			recordType: 'salesOrder',
			recordId: '42',
			targetRecordType: 'itemFulfillment',
			fields: { jsonFields: '{"shipStatus":"C"}' },
		},
		responder: () => ({ statusCode: 204, body: '', headers: { location: `${BASE}/record/v1/itemFulfillment/900` } }),
	});
	const [out] = await new NetSuite().execute.call(ctx);
	assert.equal(ctx.calls[0].method, 'POST');
	assert.equal(ctx.calls[0].url, `${BASE}/record/v1/salesOrder/42/!transform/itemFulfillment`);
	assert.deepEqual(ctx.calls[0].body, { shipStatus: 'C' });
	assert.equal(out[0].json.id, '900');
});

test('create/update send replace options as query parameters (v2 only)', async () => {
	const params = {
		resource: 'record',
		operation: 'update',
		recordType: 'salesOrder',
		recordId: '42',
		fields: { jsonFields: '{"item":{"items":[]}}' },
		writeOptions: { replaceSublists: 'item', replaceSelectedFields: true },
	};
	const ctx = makeExecuteContext({ params, responder: () => ({ statusCode: 204, headers: {} }) });
	await new NetSuite().execute.call(ctx);
	assert.deepEqual(ctx.calls[0].qs, { replace: 'item', replaceSelectedFields: 'true' });
	const v1 = makeExecuteContext({ typeVersion: 1, params, responder: () => '' });
	await new NetSuite().execute.call(v1);
	assert.equal(v1.calls[0].qs, undefined);
});

test('deleted-record queries use the isolated column constants', () => {
	assert.deepEqual(u.DELETED_RECORD_COLUMNS, {
		deletedDate: 'deleteddate',
		recordId: 'recordid',
		recordType: 'recordtypeid',
		type: 'type',
		name: 'name',
	});
	assert.equal(
		u.buildDeletedBaselineQuery("customer"),
		"SELECT TO_CHAR(MAX(t.deleteddate), 'YYYY-MM-DD HH24:MI:SS') AS ns_trigger_wm FROM deletedrecord t WHERE UPPER(t.recordtypeid) = UPPER('customer')",
	);
	assert.equal(
		u.buildDeletedRecordQuery({ recordType: "o'x", fields: '*', additionalFilters: '', watermark: '2026-10-17 09:00:00' }),
		"SELECT t.*, t.recordid AS ns_trigger_id, TO_CHAR(t.deleteddate, 'YYYY-MM-DD HH24:MI:SS') AS ns_trigger_wm " +
			"FROM deletedrecord t WHERE t.deleteddate >= TO_DATE('2026-10-17 09:00:00', 'YYYY-MM-DD HH24:MI:SS') " +
			"AND UPPER(t.recordtypeid) = UPPER('o''x') ORDER BY t.deleteddate, t.recordid",
	);
});

// Light poll() mock
const makePollContext = ({ typeVersion = 2, params, staticData = {}, mode = 'trigger', responder }) => {
	const calls = [];
	return {
		calls,
		staticData,
		getNode: () => ({ typeVersion }),
		getNodeParameter: (name, fallback) => (name in params ? params[name] : fallback),
		getWorkflowStaticData: () => staticData,
		getCredentials: async () => ({ accountId: '1234567_SB1' }),
		getMode: () => mode,
		logger: { debug() {}, info() {}, warn() {} },
		helpers: {
			httpRequestWithAuthentication: async (_t, o) => (calls.push(o), responder(o)),
			returnJsonArray: (d) => d.map((json) => ({ json })),
		},
	};
};

test('trigger v2: deleted event polls deletedrecord; items carry no _triggerMeta', async () => {
	const ctx = makePollContext({
		params: { recordType: 'customer', event: 'deleted', returnFields: '*', options: {} },
		staticData: { trigger: { watermark: '2026-10-17 09:00:00', boundaryIds: [] } },
		responder: () => ({
			items: [{ recordid: '7', name: 'Acme', ns_trigger_id: '7', ns_trigger_wm: '2026-10-17 09:01:00' }],
			hasMore: false,
		}),
	});
	const [out] = await new NetSuiteTrigger().poll.call(ctx);
	assert.match(ctx.calls[0].body.q, /FROM deletedrecord t WHERE t\.deleteddate >= /);
	assert.deepEqual(out[0].json, { recordid: '7', name: 'Acme' });
	assert.deepEqual(ctx.staticData.trigger, {
		watermark: '2026-10-17 09:01:00',
		boundaryIds: ['7'],
		key: 'deleted:customer||deleted|deleteddate',
	});
});

test('trigger v2 polls the transaction table for salesOrder; v1 keeps _triggerMeta', async () => {
	const responder = () => ({ items: [{ id: '1', ns_trigger_id: '1', ns_trigger_wm: '2026-10-17 09:01:00' }], hasMore: false });
	const state = () => ({ trigger: { watermark: '2026-10-17 09:00:00', boundaryIds: [] } });
	const v2 = makePollContext({
		params: { recordType: 'salesOrder', event: 'created', returnFields: '*', options: {} },
		staticData: state(),
		responder,
	});
	let [out] = await new NetSuiteTrigger().poll.call(v2);
	assert.match(v2.calls[0].body.q, /FROM transaction t WHERE t\.createddate >= .* AND t\.type = 'SalesOrd'/);
	assert.equal(out[0].json._triggerMeta, undefined);

	const v1 = makePollContext({
		typeVersion: 1,
		params: { recordType: 'salesOrder', event: 'created', returnFields: '*', options: {} },
		staticData: state(),
		responder,
	});
	[out] = await new NetSuiteTrigger().poll.call(v1);
	assert.match(v1.calls[0].body.q, /FROM salesOrder t WHERE t\.datecreated >= /);
	assert.ok(out[0].json._triggerMeta);
});

test('trigger v2 manual run with no rows still returns the placeholder with _triggerMeta', async () => {
	const ctx = makePollContext({
		mode: 'manual',
		params: { recordType: 'customer', event: 'updated', returnFields: '*', options: {} },
		responder: (o) => (/MAX\(/.test(o.body.q) ? { items: [{ ns_trigger_wm: '2026-10-17 09:00:00' }] } : { items: [], hasMore: false }),
	});
	const [out] = await new NetSuiteTrigger().poll.call(ctx);
	assert.equal(out.length, 1);
	assert.match(out[0].json._triggerMeta.message, /No records/);
	assert.match(ctx.calls[1].body.q, /t\.lastmodifieddate > t\.datecreated/);
});
