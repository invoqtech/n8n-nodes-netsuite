// Run with: npm run build && npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const {
	applyWatermark,
	buildBaselineQuery,
	buildTriggerQuery,
	resolveTriggerSource,
	shiftTimestamp,
	WM_COLUMN,
	WM_ID_COLUMN,
} = require('../dist/nodes/NetSuite/utils.js');

const row = (id, wm, extra = {}) => ({ id, [WM_ID_COLUMN]: id, [WM_COLUMN]: wm, links: [], ...extra });

test('shiftTimestamp moves whole hours across day and month boundaries without time zones', () => {
	assert.equal(shiftTimestamp('2026-11-01 01:30:00', -24), '2026-10-31 01:30:00');
	assert.equal(shiftTimestamp('2026-03-29 02:15:00', -3), '2026-03-28 23:15:00');
	assert.equal(shiftTimestamp('not a timestamp', -1), 'not a timestamp');
});

test('baseline query asks NetSuite for its own newest timestamp', () => {
	assert.equal(
		buildBaselineQuery('customer', 'lastmodifieddate'),
		"SELECT TO_CHAR(MAX(lastmodifieddate), 'YYYY-MM-DD HH24:MI:SS') AS ns_trigger_wm FROM customer",
	);
});

test('v1 trigger query compares in NetSuite format and orders for stable paging', () => {
	const q = buildTriggerQuery({
		recordType: 'customer',
		event: 'updated',
		fields: '*',
		dateCreatedField: 'datecreated',
		dateModifiedField: 'lastmodifieddate',
		additionalFilters: 'AND subsidiary = 1',
		watermark: '2026-10-17 09:00:00',
	});
	assert.match(q, /^SELECT t\.\*, t\.id AS ns_trigger_id, TO_CHAR\(t\.lastmodifieddate, 'YYYY-MM-DD HH24:MI:SS'\) AS ns_trigger_wm FROM customer t WHERE /);
	assert.match(q, /t\.lastmodifieddate >= TO_DATE\('2026-10-17 09:00:00', 'YYYY-MM-DD HH24:MI:SS'\)/);
	assert.match(q, /AND t\.datecreated < TO_DATE\('2026-10-17 09:00:00'/);
	assert.match(q, /AND subsidiary = 1 ORDER BY t\.lastmodifieddate, t\.id$/);
});

test('created event watches the created field', () => {
	const q = buildTriggerQuery({
		recordType: 'invoice',
		event: 'created',
		fields: 'id, tranid',
		dateCreatedField: 'datecreated',
		dateModifiedField: 'lastmodifieddate',
		additionalFilters: '',
		watermark: '2026-10-17 09:00:00',
	});
	assert.match(q, /^SELECT id, tranid, t\.id AS ns_trigger_id, TO_CHAR\(t\.datecreated/);
	assert.match(q, /ORDER BY t\.datecreated, t\.id$/);
});

test('watermark advances to newest row and remembers ids on that second', () => {
	const { items, next } = applyWatermark(
		[row('1', '2026-10-17 09:00:00'), row('2', '2026-10-17 09:05:00'), row('3', '2026-10-17 09:05:00')],
		{ watermark: '2026-10-17 09:00:00', boundaryIds: [] },
	);
	assert.deepEqual(items.map((i) => i.id), ['1', '2', '3']);
	assert.deepEqual(next, { watermark: '2026-10-17 09:05:00', boundaryIds: ['2', '3'] });
	assert.equal(items[0][WM_COLUMN], undefined);
	assert.equal(items[0][WM_ID_COLUMN], undefined);
	assert.equal(items[0].links, undefined);
});

test('rows already emitted on the boundary second are not emitted again', () => {
	const { items, next } = applyWatermark(
		[row('2', '2026-10-17 09:05:00'), row('3', '2026-10-17 09:05:00'), row('4', '2026-10-17 09:05:00')],
		{ watermark: '2026-10-17 09:05:00', boundaryIds: ['2', '3'] },
	);
	assert.deepEqual(items.map((i) => i.id), ['4']);
	assert.deepEqual(next.boundaryIds.sort(), ['2', '3', '4']);
});

test('a record modified again after it fired fires again', () => {
	const { items } = applyWatermark([row('2', '2026-10-17 09:10:00')], {
		watermark: '2026-10-17 09:05:00',
		boundaryIds: ['2'],
	});
	assert.deepEqual(items.map((i) => i.id), ['2']);
});

test('an empty poll keeps the state unchanged', () => {
	const state = { watermark: '2026-10-17 09:05:00', boundaryIds: ['2'] };
	const { items, next } = applyWatermark([], state);
	assert.equal(items.length, 0);
	assert.deepEqual(next, state);
});

const base = {
	recordType: 'customer',
	fields: '*',
	dateCreatedField: 'datecreated',
	dateModifiedField: 'lastmodifieddate',
	additionalFilters: '',
	watermark: '2026-10-17 09:00:00',
};

test('v2 updated event: modified since the watermark and after creation, whenever created', () => {
	const q = buildTriggerQuery({ ...base, event: 'updated', typeVersion: 2 });
	assert.match(
		q,
		/WHERE t\.lastmodifieddate >= TO_DATE\('2026-10-17 09:00:00', 'YYYY-MM-DD HH24:MI:SS'\) AND t\.lastmodifieddate > t\.datecreated \+ 5\/86400 ORDER BY/,
	);
	assert.doesNotMatch(q, /datecreated </, 'no longer excludes records created after the watermark');
});

test('v2 created / createdOrUpdated queries are unchanged from v1', () => {
	for (const event of ['created', 'createdOrUpdated']) {
		assert.equal(
			buildTriggerQuery({ ...base, event, typeVersion: 2 }),
			buildTriggerQuery({ ...base, event }),
		);
	}
});

test('v2 maps REST transaction names to the transaction table and type code', () => {
	const src = resolveTriggerSource('salesOrder', {}, 2);
	assert.deepEqual(src, {
		table: 'transaction',
		typeCode: 'SalesOrd',
		createdField: 'createddate',
		modifiedField: 'lastmodifieddate',
	});
	assert.equal(resolveTriggerSource('vendorbill', {}, 2).typeCode, 'VendBill', 'case-insensitive');
	assert.equal(resolveTriggerSource('itemReceipt', {}, 2).typeCode, 'ItemRcpt');
	assert.equal(resolveTriggerSource('customer', {}, 2).table, 'customer');
	assert.equal(resolveTriggerSource('salesOrder', {}, 1).table, 'salesOrder', 'v1 unchanged');
	const override = resolveTriggerSource('invoice', { createdField: 'trandate', modifiedField: ' custbody_mod ' }, 2);
	assert.equal(override.createdField, 'trandate', 'user overrides win');
	assert.equal(override.modifiedField, 'custbody_mod');
	assert.equal(override.typeCode, 'CustInvc');

	const q = buildTriggerQuery({
		...base,
		recordType: src.table,
		typeCode: src.typeCode,
		event: 'created',
		dateCreatedField: src.createdField,
		typeVersion: 2,
	});
	assert.equal(
		q,
		"SELECT t.*, t.id AS ns_trigger_id, TO_CHAR(t.createddate, 'YYYY-MM-DD HH24:MI:SS') AS ns_trigger_wm " +
			"FROM transaction t WHERE t.createddate >= TO_DATE('2026-10-17 09:00:00', 'YYYY-MM-DD HH24:MI:SS') " +
			"AND t.type = 'SalesOrd' ORDER BY t.createddate, t.id",
	);
	assert.equal(
		buildBaselineQuery('transaction', 'lastmodifieddate', 'CustInvc'),
		"SELECT TO_CHAR(MAX(t.lastmodifieddate), 'YYYY-MM-DD HH24:MI:SS') AS ns_trigger_wm FROM transaction t WHERE t.type = 'CustInvc'",
	);
});

test('every required transaction mapping is present', () => {
	const expected = {
		salesOrder: 'SalesOrd', invoice: 'CustInvc', vendorBill: 'VendBill', purchaseOrder: 'PurchOrd',
		creditMemo: 'CustCred', customerPayment: 'CustPymt', estimate: 'Estimate', journalEntry: 'Journal',
		itemFulfillment: 'ItemShip', returnAuthorization: 'RtnAuth', transferOrder: 'TrnfrOrd',
		expenseReport: 'ExpRept', deposit: 'Deposit', cashSale: 'CashSale', vendorPayment: 'VendPymt',
		itemReceipt: 'ItemRcpt',
	};
	for (const [name, code] of Object.entries(expected)) {
		assert.equal(resolveTriggerSource(name, {}, 2).typeCode, code, name);
	}
});
