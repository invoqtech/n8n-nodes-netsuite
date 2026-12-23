// Offline tests of the trigger's paging: pages continue after the last row
// read, so rows that move while the pages are read are not skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');

const { WM_COLUMN, WM_ID_COLUMN } = u;
const ts = (n) => `2026-12-01 10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

// A table that answers like SuiteQL: ordered by (timestamp, id), filtered by
// the watermark or the cursor, cut by limit and offset. `between` runs after
// each page, to change the table while it is being read.
function table(records, between = () => {}) {
	const calls = [];
	const buildQuery = (after) => JSON.stringify(after ? { after } : { from: ts(0) });
	const fetchPage = async (query, limit, offset) => {
		const { after, from } = JSON.parse(query);
		calls.push({ after, offset });
		const rows = [...records.values()]
			.filter((r) => (after ? r.wm > after.watermark || (r.wm === after.watermark && r.id > Number(after.id)) : r.wm >= from))
			.sort((a, b) => (a.wm < b.wm ? -1 : a.wm > b.wm ? 1 : a.id - b.id));
		const items = rows.slice(offset, offset + limit).map((r) => ({ [WM_ID_COLUMN]: String(r.id), [WM_COLUMN]: r.wm }));
		const hasMore = rows.length > offset + limit;
		between(calls.length);
		return { items, hasMore };
	};
	return { calls, buildQuery, fetchPage };
}
const ids = (rows) => rows.map((r) => Number(r[WM_ID_COLUMN]));
const seed = (n, wmOf) => new Map(Array.from({ length: n }, (_, i) => [i + 1, { id: i + 1, wm: wmOf(i + 1) }]));

test('pages continue after the last row and read every row once', async () => {
	const t = table(seed(25, (id) => ts(id)));
	const { rows, truncated, pages } = await u.collectTriggerRows(t.fetchPage, t.buildQuery, { pageSize: 10 });
	assert.deepEqual(ids(rows), Array.from({ length: 25 }, (_, i) => i + 1));
	assert.equal(truncated, false);
	assert.equal(pages, 3);
	assert.deepEqual(t.calls.map((c) => c.offset), [0, 0, 0]);
	assert.deepEqual(t.calls[1].after, { watermark: ts(10), id: '10' });
});

test('a record edited between pages does not make the reader skip a row', async () => {
	const records = seed(25, (id) => ts(id));
	// After page 1, record 3 is edited: it leaves the front and goes to the end.
	// With an offset, row 11 would move into position 10 and never be read.
	const t = table(records, (call) => {
		if (call === 1) records.get(3).wm = ts(100);
	});
	const { rows } = await u.collectTriggerRows(t.fetchPage, t.buildQuery, { pageSize: 10 });
	const got = ids(rows);
	for (let id = 1; id <= 25; id++) assert.ok(got.includes(id), `record ${id} was read`);
	// Record 3 was read before and after its edit: both versions are real events
	assert.equal(got.filter((id) => id === 3).length, 2);
	assert.equal(new Set(rows.map((r) => `${r[WM_COLUMN]}|${r[WM_ID_COLUMN]}`)).size, rows.length);
});

test('a record deleted between pages does not make the reader skip a row', async () => {
	const records = seed(25, (id) => ts(id));
	const t = table(records, (call) => {
		if (call === 1) records.delete(2);
	});
	const { rows } = await u.collectTriggerRows(t.fetchPage, t.buildQuery, { pageSize: 10 });
	assert.deepEqual(ids(rows), Array.from({ length: 25 }, (_, i) => i + 1));
});

test('many rows with the same timestamp across page limits: none missed, none repeated', async () => {
	// 2,500 rows in 3 seconds, so every page limit falls inside one second
	const t = table(seed(2500, (id) => ts(id % 3)));
	const { rows } = await u.collectTriggerRows(t.fetchPage, t.buildQuery, { pageSize: 1000 });
	assert.equal(rows.length, 2500);
	assert.equal(new Set(ids(rows)).size, 2500);
	const { items, next } = u.applyWatermark(rows, { watermark: ts(0), boundaryIds: [] });
	assert.equal(items.length, 2500);
	assert.equal(next.watermark, ts(2));
	assert.equal(next.boundaryIds.length, 833);
});

test('a last row without a whole-number ID falls back to the offset', async () => {
	const calls = [];
	const pagesData = [
		{ items: [{ [WM_ID_COLUMN]: 'a-1', [WM_COLUMN]: ts(1) }], hasMore: true },
		{ items: [{ [WM_ID_COLUMN]: 'a-2', [WM_COLUMN]: ts(2) }], hasMore: false },
	];
	const { rows } = await u.collectTriggerRows(
		async (query, limit, offset) => {
			calls.push({ query, offset });
			return pagesData[calls.length - 1];
		},
		(after) => (after ? 'cursor' : 'first'),
		{ pageSize: 1 },
	);
	assert.equal(rows.length, 2);
	assert.deepEqual(calls, [{ query: 'first', offset: 0 }, { query: 'first', offset: 1 }]);
});

test('a page that brings no new row stops the reader', async () => {
	let n = 0;
	const same = { items: [{ [WM_ID_COLUMN]: '1', [WM_COLUMN]: ts(1) }], hasMore: true };
	const { rows, pages } = await u.collectTriggerRows(async () => (n++, same), () => 'q', { pageSize: 1 });
	assert.equal(rows.length, 1);
	assert.equal(pages, 2);
});

test('the page limit reports truncation', async () => {
	const t = table(seed(50, (id) => ts(id)));
	const { rows, truncated } = await u.collectTriggerRows(t.fetchPage, t.buildQuery, { pageSize: 10, maxPages: 2 });
	assert.equal(rows.length, 20);
	assert.equal(truncated, true);
});

test('trigger queries with a cursor keep the type and extra filters', () => {
	const after = { watermark: '2026-12-01 10:00:05', id: '42' };
	const q = u.buildTriggerQuery({
		recordType: 'transaction', typeCode: 'SalesOrd', typeVersion: 2, event: 'updated', fields: '*',
		dateCreatedField: 'createddate', dateModifiedField: 'lastmodifieddate',
		additionalFilters: "AND t.status = 'B'", watermark: '2026-12-01 10:00:00', after,
	});
	assert.match(q, /WHERE \(t\.lastmodifieddate > TO_DATE\('2026-12-01 10:00:05'[^)]+\) OR \(t\.lastmodifieddate = TO_DATE\('2026-12-01 10:00:05'[^)]+\) AND t\.id > 42\)\) AND t\.type = 'SalesOrd' AND t\.lastmodifieddate > t\.createddate \+ 5\/86400 AND \(t\.status = 'B'\) ORDER BY t\.lastmodifieddate, t\.id$/);
	assert.doesNotMatch(q, /10:00:00/);
	const d = u.buildDeletedRecordQuery({ recordType: 'customer', fields: '*', additionalFilters: '', watermark: '2026-12-01 10:00:00', after });
	assert.match(d, /\(t\.deleteddate > TO_DATE\('2026-12-01 10:00:05'[^)]+\) OR \(t\.deleteddate = TO_DATE\('2026-12-01 10:00:05'[^)]+\) AND t\.recordid > 42\)\) AND UPPER/);
});

test('a cursor that is not a timestamp and a whole number is refused', () => {
	const base = { recordType: 'customer', event: 'created', fields: '*', dateCreatedField: 'datecreated', dateModifiedField: 'lastmodifieddate', additionalFilters: '', watermark: '2026-12-01 10:00:00' };
	assert.throws(() => u.buildTriggerQuery({ ...base, after: { watermark: '2026-12-01 10:00:05', id: '1 OR 1=1' } }), /Invalid trigger cursor/);
	assert.throws(() => u.buildTriggerQuery({ ...base, after: { watermark: "x' OR '1'='1", id: '1' } }), /Invalid trigger cursor/);
	assert.equal(u.triggerCursorOf({ [WM_COLUMN]: 'x', [WM_ID_COLUMN]: '1' }), undefined);
	assert.equal(u.triggerCursorOf(undefined), undefined);
});

test('"updated" in v2 needs the modified time to pass the created time by a margin', () => {
	const base = { recordType: 'customer', event: 'updated', typeVersion: 2, fields: '*', dateCreatedField: 'datecreated', dateModifiedField: 'lastmodifieddate', additionalFilters: '', watermark: '2026-12-01 10:00:00' };
	assert.match(u.buildTriggerQuery(base), /AND t\.lastmodifieddate > t\.datecreated \+ 5\/86400 ORDER BY/);
	assert.match(u.buildTriggerQuery({ ...base, updatedGraceSeconds: 30.9 }), /> t\.datecreated \+ 30\/86400 ORDER BY/);
	assert.match(u.buildTriggerQuery({ ...base, updatedGraceSeconds: 0 }), /AND t\.lastmodifieddate > t\.datecreated ORDER BY/);
	assert.match(u.buildTriggerQuery({ ...base, updatedGraceSeconds: -4 }), /AND t\.lastmodifieddate > t\.datecreated ORDER BY/);
	// Version 1 keeps its own definition
	assert.match(u.buildTriggerQuery({ ...base, typeVersion: 1 }), /AND t\.datecreated < TO_DATE\(/);
});
