// Live smoke test against a NetSuite sandbox, without n8n.
// Exercises the built credential (JWT PS256 token exchange), a Record GET,
// and the polling trigger's baseline + watermark queries.
//
//   npm run build
//   NS_ACCOUNT_ID=1234567_SB1 NS_CONSUMER_KEY=... NS_CERT_ID=... \
//   NS_PRIVATE_KEY_FILE=./private.pem node scripts/smoke-test.mjs [recordType] [--write]
//
// --write adds an upsert round trip on a throwaway customer (created, updated,
// read and deleted by External ID) through the NetSuite node's own code.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { NetSuiteInvoqApi } = require('../dist/credentials/NetSuiteInvoqApi.credentials.js');
const u = require('../dist/nodes/NetSuite/utils.js');

const env = (k) => {
	const v = process.env[k];
	if (!v) {
		console.error(`Missing ${k}`);
		process.exit(2);
	}
	return v;
};
const credentials = {
	accountId: env('NS_ACCOUNT_ID'),
	consumerKey: env('NS_CONSUMER_KEY'),
	certificateId: env('NS_CERT_ID'),
	privateKey: readFileSync(env('NS_PRIVATE_KEY_FILE'), 'utf8'),
};
const args = process.argv.slice(2);
const WRITE = args.includes('--write');
const recordType = args.find((a) => !a.startsWith('--')) || 'customer';
const base = u.buildSuiteTalkBaseUrl(credentials.accountId);

// Named like axios' error so n8n's NodeApiError reads it the way it does in n8n.
class AxiosError extends Error {}

// Minimal stand-in for n8n's helpers.httpRequest: string bodies are sent as-is,
// JSON responses are parsed, non-2xx responses throw with error.response.
async function httpRequest(opts) {
	const url = new URL(opts.url);
	for (const [k, v] of Object.entries(opts.qs || {})) url.searchParams.set(k, String(v));
	const body =
		opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
	const res = await fetch(url, { method: opts.method || 'GET', headers: opts.headers, body });
	const text = await res.text();
	let data = text;
	try {
		data = JSON.parse(text);
	} catch {}
	if (!res.ok) {
		const err = new AxiosError(`Request failed with status code ${res.status}`);
		err.response = { status: res.status, data };
		throw err;
	}
	return data;
}

const cred = new NetSuiteInvoqApi();
// keepGoing: rethrow instead of exiting, so cleanup in a finally block still runs
const step = async (name, fn, { keepGoing = false } = {}) => {
	process.stdout.write(`- ${name} ... `);
	try {
		const out = await fn();
		console.log('OK', out ?? '');
		return out;
	} catch (e) {
		console.log('FAIL');
		console.error('  ', e.response ? JSON.stringify(e.response.data).slice(0, 600) : e.message);
		if (keepGoing) {
			process.exitCode = 1;
			throw e;
		}
		process.exit(1);
	}
};

// The token is kept in memory only: never print it, CI logs are not a safe place.
let accessToken;
await step('1. Token exchange (certificate JWT)', async () => {
	const r = await cred.preAuthentication.call({ helpers: { httpRequest } }, credentials);
	if (!r.accessToken) throw new Error('no accessToken returned');
	accessToken = r.accessToken;
	return 'token received';
});

const authed = async (opts) => {
	const signed = await cred.authenticate({ ...credentials, accessToken }, { ...opts, headers: { ...(opts.headers || {}) } });
	return httpRequest(signed);
};
const suiteql = (q, limit = 5, offset = 0) =>
	authed({
		method: 'POST',
		url: `${base}/query/v1/suiteql`,
		qs: { limit, offset },
		body: { q },
		headers: { 'Content-Type': 'application/json', Prefer: 'transient' },
	});

await step('2. Metadata catalog (credential test endpoint)', async () => {
	await authed({ method: 'GET', url: `${base}/record/v1/metadata-catalog`, headers: { Prefer: 'transient' } });
});

const sample = await step(`3. SuiteQL: newest ${recordType} id`, async () => {
	const r = await suiteql(`SELECT id FROM ${recordType} ORDER BY lastmodifieddate DESC`, 1);
	return r.items?.[0]?.id ? `id ${r.items[0].id}` : 'no records';
});

if (sample && sample !== 'no records') {
	await step(`4. Record GET ${recordType}/${sample.slice(3)}`, async () => {
		const r = await authed({ method: 'GET', url: `${base}/record/v1/${recordType}/${sample.slice(3)}` });
		return `fields returned: ${Object.keys(r).length}`;
	});
}

const baseline = await step('5. Trigger baseline query', async () => {
	const r = await suiteql(u.buildBaselineQuery(recordType, 'lastmodifieddate'), 1);
	return r.items?.[0]?.[u.WM_COLUMN] || u.EPOCH_WATERMARK;
});

await step('6. Trigger query (SELECT t.*, ORDER BY) over the last 24h', async () => {
	const watermark = u.shiftTimestamp(baseline, -24);
	for (const fields of ['*', 'id']) {
		const q = u.buildTriggerQuery({
			recordType,
			event: 'createdOrUpdated',
			fields,
			dateCreatedField: 'datecreated',
			dateModifiedField: 'lastmodifieddate',
			additionalFilters: '',
			watermark,
		});
		const r = await suiteql(q, 5);
		const { items, next } = u.applyWatermark(r.items || [], { watermark, boundaryIds: [] });
		console.log(`\n    fields=${fields}: ${items.length} row(s), next watermark ${next.watermark}`);
		const again = u.applyWatermark(r.items || [], next);
		if (again.items.some((i) => next.boundaryIds.includes(String(i.id))))
			throw new Error('boundary de-duplication failed');
	}
	return `watermark from ${watermark}`;
});

// --- Through the NetSuite node itself (its URLs, bodies and error parsing) ---------
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { NodeApiError } = require('n8n-workflow');
const NODE = { id: 'smoke', name: 'NetSuite', type: 'netSuite', typeVersion: 1, position: [0, 0], parameters: {} };

// Runs NetSuite.execute() for one item; errors come back wrapped as n8n-core wraps them.
const runNode = async (params) => {
	const get = (path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), params);
	const ctx = {
		getNode: () => NODE,
		getInputData: () => [{ json: {} }],
		getCredentials: async () => credentials,
		continueOnFail: () => true,
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		getNodeParameter(name, _i, fallback) {
			const v = get(name);
			return v === undefined ? fallback : v;
		},
		helpers: {
			returnJsonArray: (a) => a.map((json) => ({ json })),
			httpRequestWithAuthentication: async (_cred, opts) => {
				try {
					return await authed(opts);
				} catch (e) {
					throw new NodeApiError(NODE, e);
				}
			},
		},
	};
	const out = await new NetSuite().execute.call(ctx);
	return out[0].map((i) => i.json);
};
const rec = (operation, extra) => ({ resource: 'record', operation, recordType: 'customer', ...extra });

await step('7. Node: GET a missing customer reports the NetSuite error code', async () => {
	const [r] = await runNode(rec('get', { recordId: '999999999' }));
	if (!r?.error) throw new Error(`expected an error, got ${JSON.stringify(r).slice(0, 200)}`);
	if (!/[A-Z_]{4,}: /.test(r.error)) throw new Error(`NetSuite error code missing: ${r.error}`);
	if (!/Record or resource not found/.test(r.error)) throw new Error(`404 hint missing: ${r.error}`);
	return r.error.split(' — ')[0];
});

if (WRITE) {
	const eid = `n8n-smoke-${Date.now()}`;
	const recordId = `eid:${eid}`;
	// OneWorld accounts need a subsidiary: reuse the one of the sampled customer, if any
	const subsidiaryId =
		sample && sample !== 'no records' && recordType === 'customer'
			? (await authed({ method: 'GET', url: `${base}/record/v1/customer/${sample.slice(3)}`, qs: { fields: 'subsidiary' } }))
					?.subsidiary?.id
			: undefined;
	const fields = (name) =>
		JSON.stringify({ companyname: name, ...(subsidiaryId ? { subsidiary: { id: subsidiaryId } } : {}) });
	const failIfError = (rows) => {
		if (rows[0]?.error) throw new Error(rows[0].error);
		return rows[0];
	};
	try {
		await step(`8. Node: upsert creates customer ${recordId}`, async () => {
			failIfError(await runNode(rec('upsert', { externalIdField: 'externalid', externalIdValue: eid, fields: { jsonFields: fields('n8n smoke A') } })));
			const r = failIfError(await runNode(rec('get', { recordId })));
			if (r.companyname !== 'n8n smoke A') throw new Error(`companyname is ${r.companyname}`);
			return `id ${r.id}`;
		}, { keepGoing: true });
		await step('9. Node: upsert again updates the same customer', async () => {
			failIfError(await runNode(rec('upsert', { externalIdField: 'externalid', externalIdValue: eid, fields: { jsonFields: fields('n8n smoke B') } })));
			const r = failIfError(await runNode(rec('get', { recordId })));
			if (r.companyname !== 'n8n smoke B') throw new Error(`companyname is ${r.companyname}`);
		}, { keepGoing: true });
	} finally {
		await step('10. Node: delete the test customer', async () => {
			const r = (await runNode(rec('delete', { recordId })))[0];
			// already gone (e.g. create failed) is fine; anything else is not
			if (r?.error && !/not found/i.test(r.error)) throw new Error(r.error);
			return r?.error ? 'nothing to delete' : 'deleted';
		});
	}
}

console.log('\nAll checks passed.');
