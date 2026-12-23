// Offline tests of SuiteQL query parameters: values become literals, so data cannot change the query.
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { executeContext } = require('./helpers/context');

const bind = (q, ...values) => u.bindSuiteQLParameters(q, values.map((v) => (v && v.type ? v : { value: v })));

test('text is quoted and a quote in it is doubled', () => {
	assert.equal(bind('SELECT id FROM customer WHERE companyname = ?', "O'Brien"), "SELECT id FROM customer WHERE companyname = 'O''Brien'");
});

test('an injection attempt stays inside the string', () => {
	const q = bind('SELECT id FROM customer WHERE email = ?', "x' OR '1'='1");
	assert.equal(q, "SELECT id FROM customer WHERE email = 'x'' OR ''1''=''1'");
	const q2 = bind('SELECT id FROM customer WHERE email = ?', "a'; DELETE FROM customer --");
	assert.equal(q2, "SELECT id FROM customer WHERE email = 'a''; DELETE FROM customer --'");
});

test('numbers, booleans, NULL and lists', () => {
	assert.equal(bind('a = ? AND b = ?', { value: '42', type: 'number' }, { value: -1.5, type: 'number' }), 'a = 42 AND b = -1.5');
	assert.equal(bind('a = ? AND b = ?', { value: true, type: 'boolean' }, { value: 'F', type: 'boolean' }), "a = 'T' AND b = 'F'");
	assert.equal(bind('a = ?', null), 'a = NULL');
	assert.equal(bind('id IN ?', { value: [1, '2', 3], type: 'number' }), 'id IN (1, 2, 3)');
	assert.equal(bind('name IN ?', ['a', "b'c"]), "name IN ('a', 'b''c')");
});

test('a value that is not of its type is refused, with the parameter number', () => {
	assert.throws(() => bind('a = ? AND b = ?', 1, { value: '1 OR 1=1', type: 'number' }), /Query parameter 2: "1 OR 1=1" is not a number/);
	assert.throws(() => bind('a = ?', { value: '1e5', type: 'number' }), /not a number/);
	assert.throws(() => bind('a = ?', { value: 'maybe', type: 'boolean' }), /not true or false/);
	assert.throws(() => bind('a IN ?', { value: [], type: 'number' }), /at least one value/);
	assert.throws(() => bind('a IN ?', { value: [[1]], type: 'number' }), /must not contain a list/);
	assert.throws(() => bind('a = ?', { value: { x: 1 } }), /must be text/);
	assert.throws(() => bind('a = ?', 'a\u0000b'), /NUL/);
});

test('a ? in a string, a quoted name or a comment is not a placeholder', () => {
	const q = `SELECT '?', "odd?name", 'it''s ?' FROM t -- why?\nWHERE /* ? */ a = ?`;
	assert.equal(bind(q, 'v'), `SELECT '?', "odd?name", 'it''s ?' FROM t -- why?\nWHERE /* ? */ a = 'v'`);
});

test('the number of placeholders must match the number of values', () => {
	assert.throws(() => bind('a = ? AND b = ?', 1), /more \? placeholders than the 1 parameter/);
	assert.throws(() => bind('a = ?', 1, 2), /2 parameter\(s\) given, but the query has 1/);
});

const run = async (params, over = {}) => {
	const h = executeContext({
		params: { resource: 'suiteql', operation: 'execute', queryTemplate: 'custom', returnAll: false, limit: 50, ...params },
		responses: [{ items: [{ id: '1' }], hasMore: false }],
		...over,
	});
	const out = await new NetSuite().execute.call(h.ctx);
	return { ...h, json: out[0].map((i) => i.json) };
};

test('the node sends the bound query', async () => {
	const { calls } = await run({
		query: 'SELECT id FROM customer WHERE companyname = ? AND id > ?',
		suiteqlOptions: { queryParameters: { values: [{ value: "O'Brien" }, { value: '10', type: 'number' }] } },
	});
	assert.equal(calls[0].body.q, "SELECT id FROM customer WHERE companyname = 'O''Brien' AND id > 10");
});

test('without parameters a query with a ? is sent as written', async () => {
	const { calls } = await run({ query: "SELECT id FROM customer WHERE companyname LIKE 'a?'||?", suiteqlOptions: {} });
	assert.equal(calls[0].body.q, "SELECT id FROM customer WHERE companyname LIKE 'a?'||?");
});

test('a bad parameter fails the item before any request', async () => {
	await assert.rejects(
		run({ query: 'SELECT id FROM customer WHERE id = ?', suiteqlOptions: { queryParameters: { values: [{ value: 'x', type: 'number' }] } } }),
		/Query parameter 1: "x" is not a number/,
	);
});
