// Live smoke test against a NetSuite sandbox, without n8n.
// Exercises the built credential (JWT PS256 token exchange), a Record GET,
// the polling trigger's queries (including the v2 transaction mapping and
// deleted-record table, paging, the collection filter), and with
// NS_SMOKE_WRITE=1 a write round trip. NS_SMOKE_BURST=1 adds a concurrency probe.
//
//   npm run build
//   NS_ACCOUNT_ID=1234567_SB1 NS_CONSUMER_KEY=... NS_CERT_ID=... \
//   NS_PRIVATE_KEY_FILE=./private.pem node scripts/smoke-test.mjs [recordType]
//
// NS_PRIVATE_KEY (the PEM itself) can replace NS_PRIVATE_KEY_FILE.
// NS_SMOKE_VERBOSE=1 prints NetSuite's response body when a step fails (off by
// default, because CI logs of a public repository are public).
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
	// A hung connection must fail the step, not hold the job until its time limit
	const res = await fetch(url, { method: opts.method || 'GET', headers: opts.headers, body, signal: AbortSignal.timeout(180000) });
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

const failureLine = (e) => {
	const status = u.extractStatusCode(e) ?? e.response?.status;
	const codes = u.netSuiteErrorCodes(u.extractErrorBody(e) ?? e.response?.data);
	if (process.env.NS_SMOKE_VERBOSE === '1') {
		return e.response ? JSON.stringify(e.response.data).slice(0, 600) : e.message;
	}
	// NetSuite's detail text describes the request (the query, the parameter), not record data
	const details = (u.extractErrorBody(e) ?? e.response?.data)?.['o:errorDetails'];
	const detail = Array.isArray(details) ? String(details[0]?.detail ?? '').slice(0, 300) : '';
	if (status || codes.length) {
		return `HTTP ${status ?? '?'}${codes.length ? ` ${codes.join(',')}` : ''}${detail ? `: ${detail}` : ''}`;
	}
	return String(e.message).slice(0, 200);
};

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
		// Logs of a public repository are public: print the status and NetSuite's
		// error codes, not the response body. NS_SMOKE_VERBOSE=1 prints the body.
		console.error('  ', failureLine(e));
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

// What NetSuite answered for a probe, in one line (status, error code, Retry-After)
const describeFailure = (e) => {
	const codes = u.netSuiteErrorCodes(u.extractErrorBody(e));
	const retryAfter = u.getHeader(u.extractResponseHeaders(e), 'retry-after');
	return `HTTP ${u.extractStatusCode(e) ?? '?'}${codes.length ? ` ${codes.join(',')}` : ''}${retryAfter ? ` Retry-After=${retryAfter}` : ''}`;
};
const probe = async (fn) => {
	try {
		return await fn();
	} catch (e) {
		return `rejected (${describeFailure(e)})`;
	}
};

await step('9. Paging: SuiteQL and a record collection, limit 1000 + offset', async () => {
	const max = u.NETSUITE_MAX_PAGE_SIZE;
	// SuiteQL: the first table with more than two pages of rows
	let q;
	let p1;
	for (const table of [recordType, u.TRANSACTION_TABLE, 'item', 'entity']) {
		q = `SELECT id FROM ${table} ORDER BY id`;
		p1 = await probe(() => suiteql(q, max, 0));
		if (typeof p1 !== 'string' && (p1.items || []).length === max) break;
		p1 = undefined;
	}
	if (!p1) return 'no table with 1000+ rows: paging not checked';
	if (p1.hasMore !== true) throw new Error(`full first page but hasMore is ${p1.hasMore}`);
	const p2 = await suiteql(q, max, max);
	const firstIds = new Set(p1.items.map((i) => String(i.id)));
	if ((p2.items || []).some((i) => firstIds.has(String(i.id)))) throw new Error('SuiteQL page 2 repeats rows of page 1');
	// Informational: what NetSuite does outside the assumptions the node relies on
	const over = await probe(async () => `accepted, ${(await suiteql(q, max + 1, 0)).items.length} rows`);
	const unaligned = await probe(async () => `accepted, ${(await suiteql(q, max, 500)).items.length} rows`);

	// Record collection: the first type with more than one page of records
	let collection = 'no record type with 1000+ records: collection paging not checked';
	for (const type of [recordType, 'invoice', 'salesOrder', 'journalEntry', 'vendorBill', 'customerPayment']) {
		const url = `${base}/record/v1/${type}`;
		const c1 = await probe(() => authed({ method: 'GET', url, qs: { limit: max, offset: 0 } }));
		if (typeof c1 === 'string' || (c1.items || []).length < max) continue;
		if (c1.hasMore !== true) throw new Error(`${type}: full first page but hasMore is ${c1.hasMore}`);
		const c2 = await authed({ method: 'GET', url, qs: { limit: max, offset: max } });
		const seen = new Set(c1.items.map((i) => String(i.id)));
		if ((c2.items || []).some((i) => seen.has(String(i.id)))) throw new Error(`${type}: page 2 repeats records of page 1`);
		const overC = await probe(async () => `accepted, ${((await authed({ method: 'GET', url, qs: { limit: max + 1 } })).items || []).length} records`);
		collection = `${type} collection page 2: ${(c2.items || []).length} records, hasMore ${c2.hasMore}, totalResults ${c1.totalResults ?? 'n/a'}; limit ${max + 1}: ${overC}`;
		break;
	}
	return `${q}: page 2 has ${p2.items.length} rows, hasMore ${p2.hasMore}; limit ${max + 1}: ${over}; offset 500 with limit ${max}: ${unaligned}. ${collection}`;
});

await step('10. Record collection filter q (email START_WITH "a")', async () => {
	const r = await authed({ method: 'GET', url: `${base}/record/v1/customer`, qs: { q: 'email START_WITH "a"', limit: 5 } });
	const ids = (r.items || []).map((i) => i.id);
	if (!ids.length) return 'no customer matches: filter not checked';
	const emails = [];
	for (const id of ids) {
		const rec = await authed({ method: 'GET', url: `${base}/record/v1/customer/${id}`, qs: { fields: 'email' } });
		emails.push(String(rec.email || ''));
	}
	const bad = emails.filter((e) => !e.toLowerCase().startsWith('a'));
	if (bad.length) throw new Error(`filter returned ${bad.length} record(s) whose email does not start with "a"`);
	const cased = emails.some((e) => e.startsWith('A')) ? 'matches upper and lower case' : 'only lower-case matches seen';
	return `${ids.length} record(s), all match; ${cased}`;
});

await step('11. "Record Updated": never-edited records have modified = created', async () => {
	const count = async (table, created) => {
		const r = await suiteql(
			`SELECT COUNT(*) AS total, SUM(CASE WHEN lastmodifieddate = ${created} THEN 1 ELSE 0 END) AS same, ` +
				`SUM(CASE WHEN lastmodifieddate < ${created} THEN 1 ELSE 0 END) AS earlier FROM ${table}`,
			1,
		);
		const i = r.items?.[0] || {};
		return `${table}: ${i.same ?? 0} of ${i.total ?? 0} rows have modified = created, ${i.earlier ?? 0} have modified < created`;
	};
	return `${await count('customer', u.DEFAULT_CREATED_FIELD)}; ${await count(u.TRANSACTION_TABLE, u.TRANSACTION_CREATED_FIELD)}`;
});

await step('12. SuiteQL 100,000-row cap: detected, and key-based paging continues past it', async () => {
	const max = u.NETSUITE_MAX_PAGE_SIZE;
	const cap = u.SUITEQL_MAX_ROWS;
	const q = `SELECT id FROM ${u.TRANSACTION_TABLE}`;
	const page = async (query, limit, offset) => {
		const r = await suiteql(query, limit, offset);
		return { items: r.items || [], hasMore: Boolean(r.hasMore), totalResults: u.readTotalResults(r) };
	};
	const first = await page(u.buildKeysetQuery(q, 'id'), max, 0);
	if (!(first.totalResults > cap)) return `transaction has ${first.totalResults ?? '?'} rows: cap not reachable`;
	// The last page NetSuite serves: the node's cap detection must fire here
	const tail = await u.collectPages(async (limit, offset) => page(u.buildKeysetQuery(q, 'id'), limit, cap - max + offset), {
		returnAll: true,
		limit: max,
		rowCap: max,
	});
	if (!tail.capped) throw new Error(`cap not detected: hasMore false expected with totalResults ${tail.totalResults} at row ${cap}`);
	const past = await probe(async () => `accepted, ${(await suiteql(q, max, cap)).items.length} rows`);
	if (!past.startsWith('rejected')) throw new Error(`offset ${cap} was expected to be rejected, but: ${past}`);
	// Continue after the last key, as "Page By Column" does
	const lastId = tail.items[tail.items.length - 1].id;
	const next = await page(u.buildKeysetQuery(q, 'id', lastId), max, 0);
	if (!next.items.length) throw new Error('no rows after the cap');
	if (!(BigInt(next.items[0].id) > BigInt(lastId))) throw new Error(`first id after the cap is ${next.items[0].id}, not above ${lastId}`);
	if (next.totalResults !== first.totalResults - cap) {
		throw new Error(`rows after the cap: ${next.totalResults}, expected ${first.totalResults - cap}`);
	}
	let full = '';
	if (process.env.NS_SMOKE_FULL_READ === '1') {
		const started = Date.now();
		const all = await u.collectByKey(page, { query: q, keyColumn: 'id', returnAll: true, limit: max });
		const unique = new Set(all.items.map((i) => i.id)).size;
		if (unique !== all.items.length || Math.abs(all.items.length - first.totalResults) > 50) {
			throw new Error(`full read returned ${all.items.length} rows (${unique} unique), expected about ${first.totalResults}`);
		}
		full = `; full read: ${all.items.length} unique rows in ${all.pages} requests, ${Math.round((Date.now() - started) / 1000)}s`;
	}
	return `${first.totalResults} rows; capped at ${cap} (offset ${cap}: ${past}); ${next.totalResults} rows remain after id ${lastId}${full}`;
});

await step('13. Query parameters: a quote in a value cannot change the query', async () => {
	const count = async (q) => Number((await suiteql(q, 1, 0)).items?.[0]?.n ?? NaN);
	const total = await count('SELECT COUNT(*) AS n FROM customer');
	const attack = "x' OR '1'='1";
	const bound = await count(
		u.bindSuiteQLParameters('SELECT COUNT(*) AS n FROM customer WHERE companyname = ?', [{ value: attack }]),
	);
	if (!(total > 0)) throw new Error('no customers to compare with');
	if (bound !== 0) throw new Error(`the bound query matched ${bound} row(s), expected 0`);
	const id = (await suiteql('SELECT MAX(id) AS id FROM customer', 1, 0)).items?.[0]?.id;
	const list = await suiteql(
		u.bindSuiteQLParameters('SELECT id FROM customer WHERE id IN ? AND isinactive = ?', [
			{ value: [id, id], type: 'number' },
			{ value: false, type: 'boolean' },
		]),
		5,
		0,
	);
	return `${total} customers; injection text as a parameter matched 0; number list and boolean accepted (${(list.items || []).length} row)`;
});

await step('14. Trigger paging: continue after the last row, every row once', async () => {
	const f = `'${u.NS_TS_FORMAT}'`;
	// Offset must be a multiple of the limit, so read the third page of 1,000 and take its last row
	const edge = await suiteql(
		`SELECT TO_CHAR(t.lastmodifieddate, ${f}) AS wm FROM ${u.TRANSACTION_TABLE} t ORDER BY t.lastmodifieddate DESC, t.id DESC`,
		1000,
		2000,
	);
	const watermark = edge.items?.[edge.items.length - 1]?.wm;
	if (!watermark || edge.items.length < 500) return 'fewer than 2,500 transactions: not checked';
	const where = `t.lastmodifieddate >= TO_DATE('${watermark}', ${f})`;
	const counts = async () => {
		const r = await suiteql(
			`SELECT COUNT(*) AS n, COUNT(DISTINCT TO_CHAR(t.lastmodifieddate, ${f})) AS seconds FROM ${u.TRANSACTION_TABLE} t WHERE ${where}`,
			1,
			0,
		);
		return { n: Number(r.items?.[0]?.n), seconds: Number(r.items?.[0]?.seconds) };
	};
	const before = await counts();
	const { rows, pages } = await u.collectTriggerRows(
		async (q, limit, offset) => {
			const r = await suiteql(q, limit, offset);
			return { items: r.items || [], hasMore: Boolean(r.hasMore) };
		},
		(after) =>
			u.buildTriggerQuery({
				recordType: u.TRANSACTION_TABLE,
				event: 'createdOrUpdated',
				fields: 't.id',
				dateCreatedField: u.TRANSACTION_CREATED_FIELD,
				dateModifiedField: u.DEFAULT_MODIFIED_FIELD,
				additionalFilters: '',
				watermark,
				typeVersion: 2,
				after,
			}),
	);
	const after = await counts();
	const unique = new Set(rows.map((r) => String(r[u.WM_ID_COLUMN]))).size;
	if (unique !== rows.length) throw new Error(`${rows.length - unique} repeated row(s)`);
	if (pages < 2) throw new Error(`only ${pages} page: paging was not exercised`);
	// The table can change during the read, so the row count must be between the two counts
	const [lo, hi] = [Math.min(before.n, after.n), Math.max(before.n, after.n)];
	if (rows.length < lo || rows.length > hi) throw new Error(`read ${rows.length} rows, NetSuite counts ${lo}..${hi}`);
	return `${rows.length} rows in ${pages} pages, all unique, equal to NetSuite's count; ${before.seconds} different seconds, so page limits fall inside equal timestamps`;
});

await step(`15. Trigger settle time: ${u.NS_NOW} works and no record is after it`, async () => {
	const f = `'${u.NS_TS_FORMAT}'`;
	const clock = (
		await suiteql(
			`SELECT TO_CHAR(${u.NS_NOW}, ${f}) AS now, TO_CHAR(MAX(lastmodifieddate), ${f}) AS newest, ` +
				`SUM(CASE WHEN lastmodifieddate > ${u.NS_NOW} THEN 1 ELSE 0 END) AS ahead FROM customer`,
			1,
			0,
		)
	).items?.[0];
	if (!clock?.now) throw new Error(`${u.NS_NOW} returned nothing`);
	// A record stamped after "now" means the two clocks differ: the settle limit would delay records
	if (Number(clock.ahead) > 0) throw new Error(`${clock.ahead} record(s) have a timestamp after ${u.NS_NOW} (${clock.now}); newest ${clock.newest}`);
	const q = u.buildTriggerQuery({
		recordType: 'customer',
		event: 'createdOrUpdated',
		typeVersion: 2,
		fields: 't.id',
		dateCreatedField: u.DEFAULT_CREATED_FIELD,
		dateModifiedField: u.DEFAULT_MODIFIED_FIELD,
		additionalFilters: 't.id > 0 OR t.id < 0',
		watermark: u.shiftTimestamp(clock.newest, -24),
		settleSeconds: u.DEFAULT_SETTLE_SECONDS,
	});
	const rows = (await suiteql(q, 5, 0)).items || [];
	return `${u.NS_NOW} ${clock.now}, newest record ${clock.newest}, none after it; query with settle limit and a filter in parentheses accepted (${rows.length} row(s))`;
});

await step('16. Create check: GET of an external ID that does not exist is a 404', async () => {
	const url = `${base}/record/v1/${u.buildUpsertPath('customer', `n8n-smoke-missing-${Date.now()}`, 2)}`;
	try {
		await authed({ method: 'GET', url, qs: { fields: 'id' } });
	} catch (e) {
		const status = u.extractStatusCode(e) ?? e.response?.status;
		if (status === 404) return 'HTTP 404: Create with External ID can tell "new" from "exists"';
		throw e;
	}
	throw new Error('NetSuite returned a record for an external ID that does not exist');
});

if (process.env.NS_SMOKE_WRITE === '1') {
	// A cancelled or failed run can leave test customers. Remove those older than one hour
	// (a run in progress is younger). Never fails the run.
	process.stdout.write('- W0. Remove test customers left by earlier runs ... ');
	try {
		const old = (
			await suiteql(
				`SELECT id FROM customer WHERE externalid LIKE 'n8n-smoke-%' AND datecreated < ${u.NS_NOW} - 1/24 ORDER BY id`,
				50,
			)
		).items || [];
		let removed = 0;
		for (const row of old) {
			try {
				await authed({ method: 'DELETE', url: `${base}/record/v1/customer/${u.encodeRecordRef(String(row.id))}` });
				removed++;
			} catch {
				// Counted below
			}
		}
		console.log(`OK found ${old.length}, removed ${removed}`);
	} catch (e) {
		console.log(`SKIPPED (${failureLine(e)})`);
	}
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

	// The v2 "Record Updated" query, narrowed to one record
	const updatedQuery = (recordId) =>
		u.buildTriggerQuery({
			recordType: 'customer',
			event: 'updated',
			typeVersion: 2,
			fields: 't.id',
			dateCreatedField: u.DEFAULT_CREATED_FIELD,
			dateModifiedField: u.DEFAULT_MODIFIED_FIELD,
			additionalFilters: `AND t.id = ${Number(recordId)}`,
			watermark: u.EPOCH_WATERMARK,
		});
	const updatedOrNewQuery = (recordId, settleSeconds) =>
		u.buildTriggerQuery({
			recordType: 'customer',
			event: 'createdOrUpdated',
			typeVersion: 2,
			fields: 't.id',
			dateCreatedField: u.DEFAULT_CREATED_FIELD,
			dateModifiedField: u.DEFAULT_MODIFIED_FIELD,
			additionalFilters: `t.id = ${Number(recordId)}`,
			watermark: u.EPOCH_WATERMARK,
			settleSeconds,
		});
	const created = await step(`W1. Create customer by upsert to eid:${externalId} (204 + Location)`, async () => {
		const res = await authed({ method: 'PUT', url: upsertUrl, body, headers: json, returnFullResponse: true });
		const result = u.buildWriteResult(res);
		if (!result.id) throw new Error(`no id in response: status ${res.statusCode}, headers ${JSON.stringify(res.headers)}`);
		return result;
	});
	const id = String(created.id);
	try {
		await step(
			`W1b. "Record Updated" trigger query does not return the new customer`,
			async () => {
				const f = `'${u.NS_TS_FORMAT}'`;
				const r = await suiteql(
					`SELECT TO_CHAR(datecreated, ${f}) AS c, TO_CHAR(lastmodifieddate, ${f}) AS m FROM customer WHERE id = ${Number(id)}`,
					1,
				);
				const i = r.items?.[0];
				if (!i) throw new Error('new customer not visible to SuiteQL yet');
				const hits = (await suiteql(updatedQuery(id), 5)).items || [];
				if (hits.length) throw new Error(`created ${i.c}, modified ${i.m}: the trigger would report the new record as updated`);
				return `created ${i.c}, modified ${i.m}; with the ${u.DEFAULT_UPDATED_GRACE_SECONDS}-second margin the new record is not "updated"`;
			},
			{ exit: false },
		);
		await step(
			`W1c. Settle time: a record made now is 0 to 120 s old on the ${u.NS_NOW} clock`,
			async () => {
				const n = async (cond) =>
					Number((await suiteql(`SELECT COUNT(*) AS n FROM customer WHERE id = ${Number(id)} AND ${cond}`, 1)).items?.[0]?.n);
				// Measured in this sandbox: SYSDATE was 8 hours behind the records; CURRENT_DATE matched.
				const after = await n(`lastmodifieddate > ${u.NS_NOW}`);
				const recent = await n(`lastmodifieddate > ${u.NS_NOW} - 120/86400`);
				if (after !== 0 || recent !== 1) {
					throw new Error(`different clock: record after now ${after}, within 2 minutes ${recent}`);
				}
				const held = (await suiteql(updatedOrNewQuery(id, 3600), 5)).items || [];
				const seen = (await suiteql(updatedOrNewQuery(id, 0), 5)).items || [];
				if (held.length !== 0 || seen.length !== 1) throw new Error(`settle 3600 s returned ${held.length} row(s), settle 0 returned ${seen.length}`);
				const byExternalId = await authed({ method: 'GET', url: upsertUrl, qs: { fields: 'id' } });
				if (String(byExternalId.id) !== id) throw new Error(`GET by external ID returned id ${byExternalId.id}`);
				return 'same clock; the trigger query holds the record back with a long settle time and returns it with none; GET by external ID returns the internal ID';
			},
			{ exit: false },
		);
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
		await step('W4b. "Record Updated" trigger query returns the customer after a later edit', async () => {
			const wait = (u.DEFAULT_UPDATED_GRACE_SECONDS + 2) * 1000;
			await new Promise((resolve) => setTimeout(resolve, wait));
			await authed({
				method: 'PATCH',
				url: `${recordBase}/${u.encodeRecordRef(id)}`,
				body: { comments: 'edited after the margin' },
				headers: json,
			});
			const hits = (await suiteql(updatedQuery(id), 5)).items || [];
			if (hits.length !== 1) throw new Error(`expected 1 row, got ${hits.length}`);
			return `edited ${wait / 1000}s later: reported as updated`;
		}, { exit: false });
	} catch {
		process.exitCode = 1;
	} finally {
		await step(`W5. Delete customer ${id}`, async () => {
			await authed({ method: 'DELETE', url: `${recordBase}/${u.encodeRecordRef(id)}` });
		});
		try {
			await step(
				`W6. Deleted-record row for customer ${id} matches the trigger's type filter`,
				async () => {
					const c = u.DELETED_RECORD_COLUMNS;
					const find = (where) => suiteql(`SELECT * FROM ${u.DELETED_RECORD_TABLE} t WHERE t.${c.recordId} = ${Number(id)}${where}`, 5);
					let all = { items: [] };
					for (let i = 0; i < 6 && !all.items?.length; i++) {
						if (i) await new Promise((r) => setTimeout(r, 5000));
						all = await find('');
					}
					const row = all.items?.[0];
					if (!row) throw new Error('no deletedrecord row after 25s');
					const shown = `${c.recordType}=${row[c.recordType]}, ${c.type}=${row[c.type]}, ${c.name}=${row[c.name]}`;
					const matched = await find(` AND ${u.buildDeletedTypeFilter('customer')}`);
					if (!matched.items?.length) throw new Error(`buildDeletedTypeFilter('customer') does not match the row (${shown})`);
					return shown;
				},
				{ exit: false },
			);
			await step(
				`W6b. Settle time for deletions: the deletion made now is 0 to 180 s old on the ${u.NS_DELETED_NOW} clock`,
				async () => {
					const c = u.DELETED_RECORD_COLUMNS;
					const f = `'${u.NS_TS_FORMAT}'`;
					const mine = `t.${c.recordId} = ${Number(id)} AND ${u.buildDeletedTypeFilter('customer')}`;
					const n = async (cond) =>
						Number((await suiteql(`SELECT COUNT(*) AS n FROM ${u.DELETED_RECORD_TABLE} t WHERE ${mine} AND ${cond}`, 1)).items?.[0]?.n);
					const shown = (
						await suiteql(
							`SELECT TO_CHAR(t.${c.deletedDate}, ${f}) AS d, TO_CHAR(${u.NS_DELETED_NOW}, ${f}) AS now FROM ${u.DELETED_RECORD_TABLE} t WHERE ${mine}`,
							1,
						)
					).items?.[0];
					// Measured in this sandbox: deleteddate is 8 hours from CURRENT_DATE and equal to SYSDATE.
					const after = await n(`t.${c.deletedDate} > ${u.NS_DELETED_NOW}`);
					const recent = await n(`t.${c.deletedDate} > ${u.NS_DELETED_NOW} - 180/86400`);
					if (after !== 0 || recent !== 1) {
						throw new Error(`different clock: deleted ${shown?.d}, now ${shown?.now}; after now ${after}, within 3 minutes ${recent}`);
					}
					const query = (settleSeconds) =>
						u.buildDeletedRecordQuery({
							recordType: 'customer',
							fields: `t.${c.recordId}`,
							additionalFilters: `t.${c.recordId} = ${Number(id)}`,
							watermark: u.EPOCH_WATERMARK,
							settleSeconds,
						});
					const held = (await suiteql(query(3600), 5)).items || [];
					const seen = (await suiteql(query(0), 5)).items || [];
					if (held.length !== 0 || seen.length !== 1) throw new Error(`settle 3600 s returned ${held.length} row(s), settle 0 returned ${seen.length}`);
					return `deleted ${shown?.d}, now ${shown?.now}: same clock; the deleted-record query holds the row back with a long settle time and returns it with none`;
				},
				{ exit: false },
			);
		} catch {
			process.exitCode = 1;
		}
	}
}

// --- CRUD through the NetSuite node itself (version 2), not raw requests ----------
if (process.env.NS_SMOKE_WRITE === '1') {
	const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
	const { NodeApiError } = require('n8n-workflow');
	const NODE = { id: 'smoke', name: 'NetSuite', type: 'netSuite', typeVersion: 2, position: [0, 0], parameters: {} };
	// Named like axios' error so NodeApiError reads it the way it does inside n8n
	class AxiosError extends Error {}
	const runNode = async (params, { continueOnFail = false } = {}) => {
		const read = (path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), params);
		const ctx = {
			getNode: () => NODE,
			getInputData: () => [{ json: {} }],
			getCredentials: async () => credentials,
			continueOnFail: () => continueOnFail,
			addExecutionHints() {},
			logger: { info() {}, warn() {}, error() {}, debug() {} },
			getNodeParameter(name, _i, fallback) {
				const v = read(name);
				return v === undefined ? fallback : v;
			},
			helpers: {
				returnJsonArray: (a) => (Array.isArray(a) ? a : [a]).map((json) => ({ json })),
				constructExecutionMetaData: (data, { itemData }) => data.map((d) => ({ ...d, pairedItem: itemData })),
				httpRequestWithAuthentication: async (_name, opts) => {
					try {
						return await authed(opts);
					} catch (e) {
						const ax = new AxiosError(e.message);
						ax.isAxiosError = true;
						ax.response = e.response;
						throw new NodeApiError(NODE, ax);
					}
				},
			},
		};
		const out = await new NetSuite().execute.call(ctx);
		return out[0].map((i) => i.json);
	};
	const rec = (operation, extra = {}) => ({ resource: 'record', operation, recordType: 'customer', ...extra });
	const stamp = Date.now();
	const name = `n8n smoke node ${stamp}`;
	let subsidiary = process.env.NS_SMOKE_SUBSIDIARY;
	if (!subsidiary) {
		const newest = (await suiteql('SELECT id FROM customer ORDER BY lastmodifieddate DESC', 1)).items?.[0]?.id;
		if (newest) {
			subsidiary = (await probe(() => authed({ method: 'GET', url: `${base}/record/v1/customer/${newest}`, qs: { fields: 'subsidiary' } })))?.subsidiary?.id;
		}
	}
	const fields = (extra = {}) =>
		JSON.stringify({ companyName: name, ...(subsidiary ? { subsidiary: { id: String(subsidiary) } } : {}), ...extra });
	const made = [];
	try {
		const id = await step('N1. Node Create (POST) returns the new internal ID', async () => {
			const [r] = await runNode(rec('create', { fields: { jsonFields: fields() } }));
			if (!r?.id || !/^\d+$/.test(String(r.id))) throw new Error(`no numeric id in ${JSON.stringify(r)}`);
			made.push(String(r.id));
			return String(r.id);
		}, { exit: false });
		await step(`N2. Node Get ${id}`, async () => {
			const [r] = await runNode(rec('get', { recordId: id }));
			if (r.companyName !== name) throw new Error(`companyName is ${r.companyName}`);
			return `companyName "${r.companyName}"`;
		}, { exit: false });
		await step('N3. Node Get Many with Filter (q) finds it', async () => {
			const list = await runNode(rec('getAll', { recordReturnAll: false, recordLimit: 5, listOptions: { q: `companyName START_WITH "${name}"` } }));
			if (!list.some((r) => String(r.id) === id)) throw new Error(`id ${id} not in ${JSON.stringify(list.map((r) => r.id))}`);
			return `${list.length} record(s)`;
		}, { exit: false });
		await step(`N4. Node Update ${id}, then Get shows the change`, async () => {
			const [w] = await runNode(rec('update', { recordId: id, fields: { jsonFields: JSON.stringify({ comments: 'updated through the node' }) } }));
			if (String(w?.id) !== id) throw new Error(`update returned ${JSON.stringify(w)}`);
			const [r] = await runNode(rec('get', { recordId: id, additionalOptions: { fields: 'comments' } }));
			if (r.comments !== 'updated through the node') throw new Error(`comments is ${r.comments}`);
		}, { exit: false });
		await step('N5. Node Create or Update: creates once, then updates the same record', async () => {
			const externalIdValue = `n8n-smoke-node-${stamp}`;
			const [a] = await runNode(rec('upsert', { externalIdValue, fields: { jsonFields: fields({ companyName: `${name} upsert` }) } }));
			if (a?.id) made.push(String(a.id));
			const [b] = await runNode(rec('upsert', { externalIdValue, fields: { jsonFields: fields({ companyName: `${name} upsert`, comments: 'second upsert' }) } }));
			if (!a?.id || String(a.id) !== String(b?.id)) throw new Error(`first ${JSON.stringify(a)}, second ${JSON.stringify(b)}`);
			if (String(a.id) === id) throw new Error('upsert reused the record made by Create');
			return `id ${a.id} both times`;
		}, { exit: false });
		await step('N5b. Node Create with External ID: creates when new, refuses when it exists', async () => {
			const externalId = `n8n-smoke-create-${stamp}`;
			const [a] = await runNode(rec('create', { externalId, fields: { jsonFields: fields({ companyName: `${name} create` }) } }));
			if (!a?.id) throw new Error(`no id in ${JSON.stringify(a)}`);
			made.push(String(a.id));
			let refused = '';
			try {
				await runNode(rec('create', { externalId, fields: { jsonFields: fields({ companyName: `${name} overwritten` }) } }));
			} catch (e) {
				refused = String(e.message);
			}
			if (!/already exists/.test(refused)) throw new Error(`second Create was not refused: ${refused.slice(0, 120) || 'no error'}`);
			const [r] = await runNode(rec('get', { recordId: String(a.id) }));
			if (r.companyName !== `${name} create`) throw new Error('the existing record was changed');
			return `created id ${a.id}; second Create refused; record not changed`;
		}, { exit: false });
	} catch {
		process.exitCode = 1;
	} finally {
		for (const id of made.splice(0)) {
			try {
				await step(`N6. Node Delete ${id}, then Get reports it missing`, async () => {
					const [d] = await runNode(rec('delete', { recordId: id }));
					if (d?.success !== true) throw new Error(`delete returned ${JSON.stringify(d)}`);
					const [gone] = await runNode(rec('get', { recordId: id }), { continueOnFail: true });
					if (!gone?.error || !/NONEXISTENT_ID/.test(gone.error)) throw new Error(`expected NONEXISTENT_ID, got ${JSON.stringify(gone)}`);
					return gone.error.slice(0, 90);
				}, { exit: false });
			} catch {
				process.exitCode = 1;
			}
		}
	}

	// Exploratory checks for items 9, 10 and 13 of VERIFY_IN_SANDBOX.md. A step
	// that fails here is reported, but does not fail the run: its purpose is to
	// record what NetSuite answers. Only IDs, counts and field names are printed.
	const explore = async (label, fn) => {
		try {
			return await step(label, fn, { exit: false });
		} catch {
			return undefined;
		}
	};
	await explore('C1. Node Certificate > Get Many (item 13: field names)', async () => {
		const list = await runNode({ resource: 'certificate', operation: 'getAll' });
		const keys = [...new Set(list.flatMap((c) => Object.keys(c)))].sort();
		// The shape of the expiry value with every digit and letter masked, to check the date parser
		const shape = String(list[0]?.valid_until ?? '').replace(/\d/g, '9').replace(/[A-Za-z]/g, 'a');
		const mine = u.getHeader ? list.some((c) => String(c.certificate_id) === String(credentials.certificateId)) : false;
		const { findCertificateExpiry } = require('../dist/nodes/NetSuite/certificates.js');
		const expiry = findCertificateExpiry(list, String(credentials.certificateId));
		return `${list.length} certificate(s); field names: ${keys.join(', ') || '(none)'}; valid_until shape "${shape}"; the credential's certificate is ${mine ? '' : 'not '}in the list; its expiry was ${expiry ? '' : 'not '}read`;
	});

	const tx = [];
	const order = (operation, extra = {}) => ({ resource: 'record', operation, recordType: 'salesOrder', ...extra });
	const lineCount = async (id) => {
		const r = await authed({ method: 'GET', url: `${base}/record/v1/salesOrder/${id}/item` });
		return r.totalResults ?? (r.items || []).length;
	};
	try {
		const tpl = await explore('T1. Template: newest sales order, its customer and one item', async () => {
			const so = (await suiteql(`SELECT t.id, t.entity FROM transaction t WHERE t.type = 'SalesOrd' ORDER BY t.id DESC`, 1)).items?.[0];
			if (!so) throw new Error('no sales order in this account');
			const line = (
				await suiteql(
					`SELECT tl.item FROM transactionline tl WHERE tl.transaction = ${Number(so.id)} AND tl.mainline = 'F' AND tl.taxline = 'F' AND tl.item IS NOT NULL`,
					1,
				)
			).items?.[0];
			if (!line) throw new Error(`sales order ${so.id} has no item line`);
			return { entity: String(so.entity), item: String(line.item) };
		});
		// A rate, because an item without a price needs an amount
		const line = (quantity) => ({ item: { id: tpl.item }, quantity, rate: 1 });
		const id =
			tpl &&
			(await explore('T2. Node Create sales order with two lines', async () => {
				const [r] = await runNode(
					order('create', { fields: { jsonFields: JSON.stringify({ entity: { id: tpl.entity }, orderStatus: { id: 'B' }, item: { items: [line(1), line(2)] } }) } }),
				);
				if (!r?.id) throw new Error('no id returned');
				tx.push({ type: 'salesOrder', id: String(r.id) });
				return `id ${r.id}, ${await lineCount(r.id)} line(s)`;
			}));
		const orderId = tx[0]?.id;
		if (id && orderId) {
			await explore('T3. Item 10: Update with one line and no option keeps the lines (merge)', async () => {
				await runNode(order('update', { recordId: orderId, fields: { jsonFields: JSON.stringify({ item: { items: [line(3)] } }) } }));
				const n = await lineCount(orderId);
				if (n < 2) throw new Error(`${n} line(s) left: the update replaced the sublist without the option`);
				return `${n} line(s) after the update`;
			});
			await explore('T4. Item 10: Update with Replace Sublists "item" leaves one line', async () => {
				await runNode(
					order('update', {
						recordId: orderId,
						fields: { jsonFields: JSON.stringify({ item: { items: [line(4)] } }) },
						writeOptions: { replaceSublists: 'item' },
					}),
				);
				const n = await lineCount(orderId);
				if (n !== 1) throw new Error(`${n} line(s) left, expected 1`);
				return '1 line after the update';
			});
			for (const target of ['invoice', 'itemFulfillment']) {
				const made = await explore(`T5. Item 9: Node Transform salesOrder ${orderId} to ${target}`, async () => {
					const [r] = await runNode(order('transform', { recordId: orderId, targetRecordType: target, fields: { jsonFields: '{}' } }));
					if (!r?.id) throw new Error('no id returned');
					tx.unshift({ type: target, id: String(r.id) });
					await authed({ method: 'GET', url: `${base}/record/v1/${target}/${r.id}`, qs: { fields: 'id' } });
					return `new ${target} ${r.id} opens`;
				});
				if (made) break;
			}
		}
	} finally {
		for (const t of tx) {
			await explore(`T6. Delete ${t.type} ${t.id}`, async () => {
				await authed({ method: 'DELETE', url: `${base}/record/v1/${t.type}/${t.id}` });
			});
		}
	}
}

// Opt-in: deliberately exceeds the account's concurrency limit for a moment to
// record how NetSuite reports it. Other integrations on the account may see a
// few rejected requests while it runs.
if (process.env.NS_SMOKE_BURST === '1') {
	const parallel = Number(process.env.NS_SMOKE_BURST_SIZE || 25);
	await step(`B1. ${parallel} parallel SuiteQL calls: how NetSuite reports the concurrency limit`, async () => {
		const results = await Promise.allSettled(
			Array.from({ length: parallel }, () => suiteql(`SELECT id FROM ${recordType} ORDER BY id`, 1000)),
		);
		const failures = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
		if (!failures.length) return `all ${parallel} accepted: limit not reached, raise NS_SMOKE_BURST_SIZE`;
		const kinds = {};
		const notRetried = [];
		for (const e of failures) {
			const d = u.getRetryDecision(e, { idempotent: false, attempt: 0 });
			const key = `${describeFailure(e)} -> ${d.retry ? `retry (${d.reason})` : 'NOT retried'}`;
			kinds[key] = (kinds[key] || 0) + 1;
			if (!d.retry) notRetried.push(key);
		}
		const summary = Object.entries(kinds).map(([k, n]) => `${n}x ${k}`).join('; ');
		if (notRetried.length) throw new Error(`rejections the node would not retry: ${summary}`);
		return `${parallel - failures.length} accepted, ${failures.length} rejected: ${summary}`;
	});
}

if (process.env.NS_SMOKE_BURST === '1') {
	const parallel = Number(process.env.NS_SMOKE_BURST_SIZE || 25);
	// The account may still be cooling down from B1 (Retry-After: 60)
	await new Promise((r) => setTimeout(r, 65000));
	await step(`B2. The same ${parallel} calls with Max Concurrent Requests 3: none rejected`, async () => {
		const limit = u.concurrencyLimitFor({ ...credentials, maxConcurrentRequests: 3 });
		const started = Date.now();
		const results = await Promise.allSettled(
			Array.from({ length: parallel }, () => u.withAccountSlot(limit, () => suiteql(`SELECT id FROM ${recordType} ORDER BY id`, 1000))),
		);
		const failures = results.filter((r) => r.status === 'rejected').map((r) => describeFailure(r.reason));
		if (failures.length) throw new Error(`${failures.length} rejected: ${[...new Set(failures)].join('; ')}`);
		return `${parallel} accepted in ${Math.round((Date.now() - started) / 1000)}s`;
	});
}

if (process.exitCode) {
	console.log('\nSome write checks failed (the test customer was deleted).');
	process.exit(1);
}
console.log('\nAll checks passed.');
