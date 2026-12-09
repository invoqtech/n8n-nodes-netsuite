// Live smoke test against a NetSuite sandbox, without n8n.
// Exercises the built credential (JWT PS256 token exchange), a Record GET,
// the polling trigger's queries (including the v2 transaction mapping and
// deleted-record table), and with NS_SMOKE_WRITE=1 a write round trip.
//
//   npm run build
//   NS_ACCOUNT_ID=1234567_SB1 NS_CONSUMER_KEY=... NS_CERT_ID=... \
//   NS_PRIVATE_KEY_FILE=./private.pem node scripts/smoke-test.mjs [recordType]
//
// NS_PRIVATE_KEY (the PEM itself) can replace NS_PRIVATE_KEY_FILE.
// NS_SMOKE_WRITE=1 creates, reads, updates and deletes one customer through
// an external-ID upsert (sandbox only). NS_SMOKE_SUBSIDIARY sets its
// subsidiary internal ID (required in OneWorld accounts).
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
	privateKey: process.env.NS_PRIVATE_KEY || readFileSync(env('NS_PRIVATE_KEY_FILE'), 'utf8'),
};
const recordType = process.argv[2] || 'customer';
const base = u.buildSuiteTalkBaseUrl(credentials.accountId);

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
		const err = new Error(`HTTP ${res.status}`);
		err.response = { status: res.status, data, headers: Object.fromEntries(res.headers) };
		throw err;
	}
	if (opts.returnFullResponse) {
		return { statusCode: res.status, headers: Object.fromEntries(res.headers), body: data };
	}
	return data;
}

const cred = new NetSuiteInvoqApi();
// A failing step exits, except with { exit: false }: then it throws so a
// cleanup step can still run.
const step = async (name, fn, { exit = true } = {}) => {
	process.stdout.write(`- ${name} ... `);
	try {
		const out = await fn();
		console.log('OK', out === undefined ? '' : typeof out === 'string' ? out : JSON.stringify(out));
		return out;
	} catch (e) {
		console.log('FAIL');
		console.error('  ', e.response ? JSON.stringify(e.response.data).slice(0, 600) : e.message);
		if (exit) process.exit(1);
		throw e;
	}
};

let accessToken;
await step('1. Token exchange (certificate JWT)', async () => {
	const r = await cred.preAuthentication.call({ helpers: { httpRequest } }, credentials);
	if (!r.accessToken) throw new Error('no accessToken returned');
	accessToken = r.accessToken; // never printed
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

await step('7. Transaction table: type codes used by the v2 trigger mapping', async () => {
	const r = await suiteql(
		'SELECT type, COUNT(*) AS n, MAX(createddate) AS c, MAX(lastmodifieddate) AS m FROM transaction GROUP BY type',
		1000,
	);
	const present = new Set((r.items || []).map((i) => i.type));
	const mapped = Object.entries(u.TRANSACTION_TYPE_CODES);
	const missing = mapped.filter(([, code]) => !present.has(code)).map(([name, code]) => `${name}=${code}`);
	return `${mapped.length - missing.length}/${mapped.length} mapped codes present` + (missing.length ? `; not in this account: ${missing.join(', ')}` : '');
});

await step('8. Deleted-record table and columns', async () => {
	const r = await suiteql(u.buildDeletedBaselineQuery(recordType), 1);
	const recent = await suiteql(`SELECT * FROM ${u.DELETED_RECORD_TABLE} ORDER BY ${u.DELETED_RECORD_COLUMNS.deletedDate} DESC`, 3);
	const columns = Object.keys(recent.items?.[0] || {}).filter((k) => k !== 'links');
	return `newest ${recordType} deletion ${r.items?.[0]?.[u.WM_COLUMN] || 'none'}; columns: ${columns.join(', ') || '(no rows)'}`;
});

if (process.env.NS_SMOKE_WRITE === '1') {
	const externalId = `n8n-smoke-${Date.now()}`;
	const recordBase = `${base}/record/v1/customer`;
	const upsertUrl = `${base}/record/v1/${u.buildUpsertPath('customer', externalId, 2)}`;
	const body = { companyName: `n8n smoke ${externalId}` };
	// OneWorld accounts require a subsidiary. NS_SMOKE_SUBSIDIARY wins; otherwise
	// reuse the subsidiary of the newest customer, if the account has one.
	let subsidiary = process.env.NS_SMOKE_SUBSIDIARY;
	if (!subsidiary) {
		try {
			const newest = (await suiteql('SELECT id FROM customer ORDER BY lastmodifieddate DESC', 1)).items?.[0]?.id;
			if (newest) {
				const r = await authed({ method: 'GET', url: `${recordBase}/${newest}`, qs: { fields: 'subsidiary' } });
				subsidiary = r?.subsidiary?.id;
			}
		} catch {
			// not a OneWorld account, or the role cannot read it: create without one
		}
	}
	if (subsidiary) body.subsidiary = { id: String(subsidiary) };
	const json = { 'Content-Type': 'application/json' };

	const created = await step(`W1. Create customer by upsert to eid:${externalId} (204 + Location)`, async () => {
		const res = await authed({ method: 'PUT', url: upsertUrl, body, headers: json, returnFullResponse: true });
		const result = u.buildWriteResult(res);
		if (!result.id) throw new Error(`no id in response: status ${res.statusCode}, headers ${JSON.stringify(res.headers)}`);
		return result;
	});
	const id = String(created.id);
	try {
		await step(
			`W2. Read customer ${id}`,
			async () => {
				const r = await authed({ method: 'GET', url: `${recordBase}/${u.encodeRecordRef(id)}` });
				if (String(r.externalId) !== externalId) throw new Error(`externalId is ${r.externalId}`);
				return `externalId ${r.externalId}`;
			},
			{ exit: false },
		);
		await step(`W3. Update customer ${id} (PATCH)`, async () => {
			const res = await authed({
				method: 'PATCH',
				url: `${recordBase}/${u.encodeRecordRef(id)}`,
				body: { comments: 'updated by n8n smoke test' },
				headers: json,
				returnFullResponse: true,
			});
			return u.buildWriteResult(res, id);
		}, { exit: false });
		await step('W4. Upsert the same external ID again updates the same record', async () => {
			const res = await authed({ method: 'PUT', url: upsertUrl, body: { ...body, comments: 'upserted twice' }, headers: json, returnFullResponse: true });
			const again = u.buildWriteResult(res);
			if (again.id && String(again.id) !== id) throw new Error(`second upsert returned id ${again.id}, expected ${id}`);
			return again;
		}, { exit: false });
	} catch {
		process.exitCode = 1;
	} finally {
		await step(`W5. Delete customer ${id}`, async () => {
			await authed({ method: 'DELETE', url: `${recordBase}/${u.encodeRecordRef(id)}` });
		});
	}
}

if (process.exitCode) {
	console.log('\nSome write checks failed (the test customer was deleted).');
	process.exit(1);
}
console.log('\nAll checks passed.');
