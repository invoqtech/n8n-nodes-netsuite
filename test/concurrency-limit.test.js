// The opt-in per-account limit on requests in flight (credential field
// Max Concurrent Requests), shared by every execution in this n8n process.
const test = require('node:test');
const assert = require('node:assert/strict');
const u = require('../dist/nodes/NetSuite/utils.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { NetSuiteInvoqApi } = require('../dist/credentials/NetSuiteInvoqApi.credentials.js');
const { executeContext } = require('./helpers/context');

const tick = () => new Promise((r) => setImmediate(r));
// A job that records how many run at once and finishes when released
function tracker() {
	const t = { running: 0, peak: 0, started: [], release: [] };
	t.job = (name) => async () => {
		t.running++;
		t.peak = Math.max(t.peak, t.running);
		t.started.push(name);
		await new Promise((r) => t.release.push(r));
		t.running--;
		return name;
	};
	t.finishAll = async () => {
		while (t.release.length || t.running) {
			t.release.splice(0).forEach((r) => r());
			await tick();
		}
	};
	return t;
}

test('concurrencyLimitFor: off unless the credential sets a positive number', () => {
	assert.equal(u.concurrencyLimitFor({ accountId: '1_SB1' }), undefined);
	assert.equal(u.concurrencyLimitFor({ accountId: '1_SB1', maxConcurrentRequests: 0 }), undefined);
	assert.equal(u.concurrencyLimitFor({ accountId: '1_SB1', maxConcurrentRequests: 'x' }), undefined);
	assert.deepEqual(u.concurrencyLimitFor({ accountId: ' 1234567_SB1 ', maxConcurrentRequests: 4.9 }), { key: '1234567-sb1', max: 4 });
});

test('the credential offers Max Concurrent Requests, off by default', () => {
	const f = new NetSuiteInvoqApi().properties.find((p) => p.name === 'maxConcurrentRequests');
	assert.equal(f.type, 'number');
	assert.equal(f.default, 0);
});

test('never more than the limit in flight; the rest start in arrival order', async () => {
	const t = tracker();
	const limit = { key: 'acct-a', max: 3 };
	const all = Promise.all(Array.from({ length: 10 }, (_, i) => u.withAccountSlot(limit, t.job(i))));
	await tick();
	assert.equal(t.running, 3);
	assert.deepEqual(u.slotUsage('acct-a'), { active: 3, waiting: 7 });
	await t.finishAll();
	assert.deepEqual(await all, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	assert.equal(t.peak, 3);
	assert.deepEqual(t.started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	assert.deepEqual(u.slotUsage('acct-a'), { active: 0, waiting: 0 });
});

test('no limit runs everything at once', async () => {
	const t = tracker();
	const all = Promise.all(Array.from({ length: 5 }, (_, i) => u.withAccountSlot(undefined, t.job(i))));
	await tick();
	assert.equal(t.running, 5);
	await t.finishAll();
	await all;
});

test('accounts do not share slots', async () => {
	const t = tracker();
	const all = Promise.all([
		u.withAccountSlot({ key: 'acct-b', max: 1 }, t.job('b1')),
		u.withAccountSlot({ key: 'acct-b', max: 1 }, t.job('b2')),
		u.withAccountSlot({ key: 'acct-c', max: 1 }, t.job('c1')),
	]);
	await tick();
	assert.deepEqual(t.started, ['b1', 'c1']);
	await t.finishAll();
	await all;
});

test('a failing request frees its slot', async () => {
	const limit = { key: 'acct-d', max: 1 };
	await assert.rejects(u.withAccountSlot(limit, async () => { throw new Error('boom'); }), /boom/);
	assert.equal(await u.withAccountSlot(limit, async () => 'next'), 'next');
	assert.deepEqual(u.slotUsage('acct-d'), { active: 0, waiting: 0 });
});

test('a request that waits too long goes ahead anyway, so a stuck request cannot block the account', async () => {
	const t = tracker();
	const limit = { key: 'acct-e', max: 1 };
	const stuck = u.withAccountSlot(limit, t.job('stuck'));
	await tick();
	let waited;
	const second = await u.withAccountSlot(limit, async () => 'went ahead', { maxWaitMs: 20, onTimeout: (ms) => (waited = ms) });
	assert.equal(second, 'went ahead');
	assert.equal(waited, 20);
	await t.finishAll();
	await stuck;
	assert.deepEqual(u.slotUsage('acct-e'), { active: 0, waiting: 0 });
});

test('two executions of the node on one account share the limit', async () => {
	let running = 0;
	let peak = 0;
	const slow = async () => {
		running++;
		peak = Math.max(peak, running);
		await new Promise((r) => setTimeout(r, 15));
		running--;
		return { id: '1' };
	};
	const execution = (max) => {
		const h = executeContext({
			params: Array.from({ length: 4 }, (_, i) => ({ resource: 'record', operation: 'get', recordType: 'customer', recordId: String(i + 1) })),
			responses: Array.from({ length: 4 }, () => slow),
		});
		// the response functions above are async: the helper awaits what they return
		const original = h.ctx.helpers.httpRequestWithAuthentication;
		h.ctx.helpers.httpRequestWithAuthentication = async (...a) => await original(...a);
		h.ctx.getCredentials = async () => ({ accountId: '7777777_SB1', maxConcurrentRequests: max });
		return new NetSuite().execute.call(h.ctx);
	};
	await Promise.all([execution(1), execution(1), execution(1)]);
	assert.equal(peak, 1, 'three parallel executions, one request at a time');

	peak = 0;
	await Promise.all([execution(0), execution(0), execution(0)]);
	assert.equal(peak, 3, 'without a limit each execution sends its own request');
});
