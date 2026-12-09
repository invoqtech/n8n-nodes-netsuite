// NetSuite serves at most 100,000 rows of one SuiteQL query and then answers
// hasMore: false although totalResults is larger (observed in a sandbox).
// These tests cover detecting that and reading on by key ("Page By Column").
const test = require('node:test');
const assert = require('node:assert/strict');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const u = require('../dist/nodes/NetSuite/utils.js');
const { executeContext } = require('./helpers/context');

const rows = (from, n) => Array.from({ length: n }, (_, i) => ({ id: String(from + i) }));

test('buildKeysetQuery wraps the query, orders by the key and continues after a value', () => {
	assert.equal(
		u.buildKeysetQuery('SELECT id, tranid FROM transaction WHERE type = \'SalesOrd\' ;', 'id'),
		"SELECT * FROM (SELECT id, tranid FROM transaction WHERE type = 'SalesOrd') ns_page ORDER BY ns_page.id",
	);
	assert.equal(
		u.buildKeysetQuery('SELECT id FROM customer', 'id', '620161'),
		'SELECT * FROM (SELECT id FROM customer) ns_page WHERE ns_page.id > 620161 ORDER BY ns_page.id',
	);
});

test('buildKeysetQuery rejects anything but a plain column name and whole-number values', () => {
	assert.throws(() => u.buildKeysetQuery('SELECT 1', 't.id'), /Page By Column must be a plain column name/);
	assert.throws(() => u.buildKeysetQuery('SELECT 1', 'id; DROP'), /Page By Column must be a plain column name/);
	assert.throws(() => u.buildKeysetQuery('SELECT 1', 'id', "1' OR '1'='1"), /must hold whole numbers/);
	assert.throws(() => u.buildKeysetQuery('SELECT 1', 'id', '007'), /must hold whole numbers/);
});

test('collectPages reports capped only when NetSuite stops at the cap with more rows reported', async () => {
	const at = (total, cap) =>
		u.collectPages(async (limit, offset) => ({ items: rows(offset, Math.min(limit, cap - offset)), hasMore: offset + limit < cap, totalResults: total }), {
			returnAll: true,
			limit: 1000,
			rowCap: cap,
		});
	const capped = await at(5000, 3000);
	assert.equal(capped.capped, true);
	assert.equal(capped.items.length, 3000);
	assert.equal(capped.totalResults, 5000);
	// all rows served: not capped
	assert.equal((await at(3000, 3000)).capped, false);
	// fewer rows than totalResults below the cap = rows deleted while paging, not the cap
	const shrunk = await u.collectPages(async () => ({ items: rows(0, 990), hasMore: false, totalResults: 1000 }), { returnAll: true, limit: 1000 });
	assert.equal(shrunk.capped, false);
});

// A fake NetSuite holding `total` ids, serving at most `cap` rows per query
const fakeNetSuite = (total, cap, queries) => async (query, limit, offset) => {
	queries.push({ query, limit, offset });
	const after = /ns_page\.id > (\d+)/.exec(query);
	const start = after ? Number(after[1]) + 1 : 1;
	const remaining = total - start + 1;
	if (offset >= cap) throw new Error('INVALID_PARAMETER');
	const n = Math.max(0, Math.min(limit, remaining - offset, cap - offset));
	return { items: rows(start + offset, n), hasMore: offset + n < Math.min(remaining, cap), totalResults: remaining };
};

test('collectByKey reads past the cap in several passes without gaps or repeats', async () => {
	const queries = [];
	const r = await u.collectByKey(fakeNetSuite(7500, 3000, queries), { query: 'SELECT id FROM t', keyColumn: 'id', returnAll: true, limit: 1000, rowCap: 3000 });
	assert.equal(r.items.length, 7500);
	assert.deepEqual([r.items[0].id, r.items[2999].id, r.items[3000].id, r.items[7499].id], ['1', '3000', '3001', '7500']);
	assert.equal(new Set(r.items.map((i) => i.id)).size, 7500);
	assert.equal(r.totalResults, 7500);
	assert.equal(r.capped, false);
	const passes = [...new Set(queries.map((q) => q.query))];
	assert.equal(passes.length, 3);
	assert.match(passes[1], /WHERE ns_page\.id > 3000 ORDER BY ns_page\.id$/);
	assert.ok(queries.every((q) => q.offset % q.limit === 0), 'offsets stay multiples of the page size');
});

test('collectByKey stops at a limit that lies past the cap', async () => {
	const r = await u.collectByKey(fakeNetSuite(7500, 3000, []), { query: 'SELECT id FROM t', keyColumn: 'id', returnAll: false, limit: 4500, rowCap: 3000 });
	assert.equal(r.items.length, 4500);
	assert.equal(r.items[4499].id, '4500');
});

test('collectByKey fails when the key repeats, is missing or is not a whole number', async () => {
	const one = (items) => u.collectByKey(async () => ({ items, hasMore: false }), { query: 'q', keyColumn: 'id', returnAll: true, limit: 1000 });
	await assert.rejects(one([{ id: '1' }, { id: '1' }]), /must be unique: value 1 is repeated/);
	await assert.rejects(one([{ id: '2' }, { id: '1' }]), /repeated or out of order/);
	await assert.rejects(one([{ name: 'x' }]), /must be a whole-number column.*no value/);
	await assert.rejects(one([{ id: 'ABC' }]), /found "ABC"/);
});

test('collectByKey shares the page budget across passes', async () => {
	const r = await u.collectByKey(fakeNetSuite(7500, 3000, []), { query: 'q', keyColumn: 'id', returnAll: true, limit: 1000, rowCap: 3000, maxPages: 4 });
	assert.equal(r.truncated, true);
	assert.equal(r.items.length, 4000);
});

// ---------------------------------------------------------------- through the node
const CAP = u.SUITEQL_MAX_ROWS;
const lastPage = (total) => ({ items: rows(CAP - 999, 1000), hasMore: false, totalResults: total });
const fullPages = () => Array.from({ length: CAP / 1000 - 1 }, (_, p) => ({ items: rows(p * 1000 + 1, 1000), hasMore: true, totalResults: 191696 }));
const suiteql = (extra) => ({ resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', query: 'SELECT id FROM transaction', returnAll: true, ...extra });
const run = async (opts) => {
	const h = executeContext(opts);
	const out = await new NetSuite().execute.call(h.ctx);
	return { ...h, json: out[0].map((i) => i.json) };
};

test('v2 Return All fails at the 100,000-row cap instead of silently dropping rows', async () => {
	await assert.rejects(
		run({ params: suiteql({}), responses: [...fullPages(), lastPage(191696)] }),
		/returned 100000 of 191696 rows.*Page By Column/s,
	);
});

test('v2 Allow Truncated Results returns the capped rows', async () => {
	const { json } = await run({ params: suiteql({ suiteqlOptions: { allowTruncated: true } }), responses: [...fullPages(), lastPage(191696)] });
	assert.equal(json.length, CAP);
});

test('v1 keeps returning the capped rows, as before', async () => {
	const { json } = await run({ typeVersion: 1, params: suiteql({}), responses: [...fullPages(), lastPage(191696)] });
	assert.equal(json.length, CAP);
});

test('v2 Page By Column reads all rows and sends the wrapped, ordered query', async () => {
	const { json, calls } = await run({
		params: suiteql({ suiteqlOptions: { pageByColumn: 'id' } }),
		responses: [
			...fullPages(),
			lastPage(100500),
			{ items: rows(CAP + 1, 500), hasMore: false, totalResults: 500 },
		],
	});
	assert.equal(json.length, 100500);
	assert.equal(json[100499].id, '100500');
	assert.equal(calls[0].body.q, 'SELECT * FROM (SELECT id FROM transaction) ns_page ORDER BY ns_page.id');
	assert.equal(calls[100].body.q, `SELECT * FROM (SELECT id FROM transaction) ns_page WHERE ns_page.id > ${CAP} ORDER BY ns_page.id`);
	assert.deepEqual(calls[100].qs, { limit: 1000, offset: 0 });
});

test('v2 Page By Column with a column the query does not return fails clearly', async () => {
	await assert.rejects(
		run({ params: suiteql({ suiteqlOptions: { pageByColumn: 'internalid' } }), responses: [{ items: [{ id: '1' }], hasMore: false }] }),
		(e) => e.name === 'NodeOperationError' && /Page By Column "internalid" must be a whole-number column/.test(e.message),
	);
});
