// Offline tests of NetSuiteTrigger.poll(): baseline, watermark state, paging, dedupe, manual runs, errors.
const test = require('node:test');
const assert = require('node:assert/strict');
const { NetSuiteTrigger } = require('../dist/nodes/NetSuite/NetSuiteTrigger.node.js');
const { WM_COLUMN, WM_ID_COLUMN, EPOCH_WATERMARK } = require('../dist/nodes/NetSuite/utils.js');
const { pollContext, netsuiteHttpError, nsErrorBody } = require('./helpers/context');

const params = (over = {}) => ({ recordType: 'customer', event: 'createdOrUpdated', returnFields: '*', options: {}, ...over });
const row = (id, wm) => ({ id, [WM_ID_COLUMN]: id, [WM_COLUMN]: wm, links: [] });
const poll = async (opts) => {
	const h = pollContext(opts);
	const out = await new NetSuiteTrigger().poll.call(h.ctx);
	return { ...h, out, json: out ? out[0].map((i) => i.json) : null };
};

test('first scheduled poll only records a baseline from NetSuite and emits nothing', async () => {
	const { out, calls, staticData } = await poll({
		params: params(),
		staticData: { lastTimeChecked: 'old-1.x-state' },
		responses: [{ items: [{ [WM_COLUMN]: '2026-12-01 10:00:00' }] }],
	});
	assert.equal(out, null);
	assert.equal(calls.length, 1);
	assert.match(calls[0].body.q, /SELECT TO_CHAR\(MAX\(lastmodifieddate\)/);
	assert.deepEqual(calls[0].qs, { limit: 1, offset: 0 });
	assert.deepEqual(staticData.trigger, { watermark: '2026-12-01 10:00:00', boundaryIds: [], key: 'customer||createdorupdated|lastmodifieddate' });
	assert.equal(staticData.lastTimeChecked, undefined, 'pre-1.0 state is dropped, not replayed');
});

test('baseline on an empty table falls back to the epoch watermark', async () => {
	const { staticData } = await poll({ params: params(), responses: [{ items: [] }] });
	assert.equal(staticData.trigger.watermark, EPOCH_WATERMARK);
});

test('next poll queries from the watermark, pages, strips helper columns and saves state', async () => {
	const page1 = Array.from({ length: 1000 }, (_, i) => row(String(i + 1), '2026-12-01 10:00:05'));
	const { json, calls, staticData } = await poll({
		params: params(),
		staticData: { trigger: { watermark: '2026-12-01 10:00:00', boundaryIds: [] } },
		responses: [{ items: page1, hasMore: true }, { items: [row('1001', '2026-12-01 10:00:09')], hasMore: false }],
	});
	assert.equal(calls.length, 2);
	// Page 2 continues after the last row of page 1, not at an offset
	assert.deepEqual(calls.map((c) => c.qs), [{ limit: 1000, offset: 0 }, { limit: 1000, offset: 0 }]);
	assert.match(calls[0].body.q, /t\.lastmodifieddate >= TO_DATE\('2026-12-01 10:00:00'/);
	assert.match(
		calls[1].body.q,
		/\(t\.lastmodifieddate > TO_DATE\('2026-12-01 10:00:05', '[^']+'\) OR \(t\.lastmodifieddate = TO_DATE\('2026-12-01 10:00:05', '[^']+'\) AND t\.id > 1000\)\)/,
	);
	assert.equal(json[0]._triggerMeta.query, calls[0].body.q, 'the reported query is the first one');
	assert.equal(json.length, 1001);
	assert.deepEqual(Object.keys(json[0]).sort(), ['_triggerMeta', 'id']);
	assert.equal(json[0]._triggerMeta.polledFrom, '2026-12-01 10:00:00');
	assert.deepEqual(staticData.trigger, { watermark: '2026-12-01 10:00:09', boundaryIds: ['1001'], key: 'customer||createdorupdated|lastmodifieddate' });
});

test('records already emitted in the boundary second are not emitted twice', async () => {
	const { json, staticData } = await poll({
		params: params(),
		staticData: { trigger: { watermark: '2026-12-01 10:00:09', boundaryIds: ['1001'] } },
		responses: [{ items: [row('1001', '2026-12-01 10:00:09'), row('1002', '2026-12-01 10:00:09')], hasMore: false }],
	});
	assert.deepEqual(json.map((r) => r.id), ['1002']);
	assert.deepEqual(staticData.trigger.boundaryIds.sort(), ['1001', '1002']);
});

test('a scheduled poll with no new records returns null and keeps the watermark', async () => {
	const state = { watermark: '2026-12-01 10:00:09', boundaryIds: ['1001'] };
	const { out, staticData } = await poll({
		params: params(),
		staticData: { trigger: { ...state } },
		responses: [{ items: [row('1001', '2026-12-01 10:00:09')], hasMore: false }],
	});
	assert.equal(out, null);
	// State saved before 1.2.1 has no key: it is kept and takes the key of the current settings
	assert.deepEqual(staticData.trigger, { ...state, key: 'customer||createdorupdated|lastmodifieddate' });
});

test('a manual run looks back N hours, returns records and does not move saved state', async () => {
	const staticData = {};
	const { json, calls } = await poll({
		mode: 'manual',
		params: params({ options: { lookbackHours: 48 } }),
		staticData,
		responses: [{ items: [{ [WM_COLUMN]: '2026-12-03 00:00:00' }] }, { items: [row('5', '2026-12-02 12:00:00')], hasMore: false }],
	});
	assert.match(calls[1].body.q, /TO_DATE\('2026-12-01 00:00:00'/, '48h before the NetSuite baseline');
	assert.deepEqual(json.map((r) => r.id), ['5']);
	assert.equal(staticData.trigger, undefined);
});

test('a manual run with nothing found explains why instead of returning nothing', async () => {
	const { json } = await poll({
		mode: 'manual',
		params: params(),
		staticData: { trigger: { watermark: '2026-12-01 10:00:00', boundaryIds: [] } },
		responses: [{ items: [], hasMore: false }],
	});
	assert.equal(json.length, 1);
	assert.match(json[0]._triggerMeta.message, /No records found/);
});

test('"created" watches datecreated; "updated" excludes records created since the watermark', async () => {
	const st = () => ({ trigger: { watermark: '2026-12-01 10:00:00', boundaryIds: [] } });
	const c = await poll({ params: params({ event: 'created' }), staticData: st(), responses: [{ items: [] }] });
	assert.match(c.calls[0].body.q, /WHERE t\.datecreated >= /);
	const u = await poll({ params: params({ event: 'updated' }), staticData: st(), responses: [{ items: [] }] });
	assert.match(u.calls[0].body.q, /t\.lastmodifieddate >= .* AND t\.datecreated < /);
});

test('custom date fields, return fields and additional filters reach the query', async () => {
	const { calls } = await poll({
		params: params({ returnFields: 't.id, t.email', options: { dateModifiedField: 'custentity_mod', additionalFilters: "AND t.isinactive = 'F'" } }),
		staticData: { trigger: { watermark: '2026-12-01 10:00:00', boundaryIds: [] } },
		responses: [{ items: [] }],
	});
	const q = calls[0].body.q;
	assert.match(q, /^SELECT t\.id, t\.email, t\.id AS ns_trigger_id/);
	assert.match(q, /t\.custentity_mod >= /);
	assert.match(q, /AND t\.isinactive = 'F' ORDER BY t\.custentity_mod, t\.id$/);
});

test('a NetSuite error during polling names the failing query and keeps state', async () => {
	const state = { watermark: '2026-12-01 10:00:00', boundaryIds: [] };
	const staticData = { trigger: { ...state } };
	await assert.rejects(
		poll({
			params: params(),
			staticData,
			responses: [netsuiteHttpError(400, nsErrorBody(400, 'Bad Request', 'INVALID_PARAMETER', 'Invalid search query.'))],
		}),
		/NetSuite Trigger error \[query: SELECT .*FROM customer t/,
	);
	assert.deepEqual(staticData.trigger, state, 'a failed poll must not advance the watermark');
});
