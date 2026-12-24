import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodeProperties,
	INodePropertyOptions,
	IPollFunctions,
} from 'n8n-workflow';
import { sleep } from 'n8n-workflow';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Safety limit for pagination loops to prevent infinite iteration */
export const MAX_PAGES = 500;

// ---------------------------------------------------------------------------
// Account & URL helpers
// ---------------------------------------------------------------------------

export function normalizeAccountId(accountId: string): string {
	return String(accountId ?? '')
		.trim()
		.toLowerCase()
		.replace(/_/g, '-');
}

/**
 * The account ID as a host name label. It becomes part of the host that
 * receives the signed token request, so anything but letters, digits and
 * hyphens is refused: "evil.example/x#" would send the request elsewhere.
 */
export function accountHostLabel(accountId: string): string {
	const label = normalizeAccountId(accountId);
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(label)) {
		throw new Error(
			'NetSuite Account ID is not valid: use letters, digits, hyphen and underscore only (for example 1234567 or 1234567_SB1).',
		);
	}
	return label;
}

/**
 * A record type, table or field name that goes into a URL path or a query.
 * Workflow data and AI tools can supply these values, so only letters, digits
 * and underscore pass: "salesOrder/1/!transform/invoice?x=" is refused.
 */
export function assertIdentifier(value: string, label: string): string {
	const text = String(value ?? '').trim();
	if (!/^[A-Za-z0-9_]+$/.test(text)) {
		throw new Error(`${label} is not valid: use letters, digits and underscore only (received ${JSON.stringify(text.slice(0, 60))}).`);
	}
	return text;
}

export function buildSuiteTalkBaseUrl(accountId: string): string {
	return `https://${accountHostLabel(accountId)}.suitetalk.api.netsuite.com/services/rest`;
}

export function buildRestletBaseUrl(accountId: string): string {
	return `https://${accountHostLabel(accountId)}.restlets.api.netsuite.com/app/site/hosting/restlet.nl`;
}

// ---------------------------------------------------------------------------
// Trigger watermark helpers
//
// All trigger timestamps are produced by NetSuite itself (TO_CHAR in the
// user's NetSuite time zone) and compared back with TO_DATE in the same
// session, so the n8n server clock and time zone never enter the comparison.
// ---------------------------------------------------------------------------

/** Format used for every trigger timestamp, on both sides of the comparison */
export const NS_TS_FORMAT = 'YYYY-MM-DD HH24:MI:SS';

/** Watermark used when the monitored table is empty */
export const EPOCH_WATERMARK = '1970-01-01 00:00:00';

/** Helper columns the trigger adds to its query and strips from output */
export const WM_COLUMN = 'ns_trigger_wm';
export const WM_ID_COLUMN = 'ns_trigger_id';

export interface TriggerState {
	watermark: string;
	boundaryIds: string[];
	/** The settings this state belongs to; see triggerStateKey */
	key?: string;
}

/**
 * Identifies what a trigger state was collected for. A watermark of one
 * record type, event or date field means nothing for another: after such a
 * change the trigger takes a new baseline instead of replaying old records.
 */
export function triggerStateKey(parts: {
	table: string;
	typeCode?: string;
	event: string;
	watermarkField: string;
}): string {
	return [parts.table, parts.typeCode ?? '', parts.event, parts.watermarkField].map((p) => String(p).toLowerCase()).join('|');
}

/**
 * State to continue from, or undefined when a new baseline is needed.
 * State saved before 1.3.0 has no key: it is kept and takes the current key.
 */
export function usableTriggerState(state: TriggerState | undefined, key: string): TriggerState | undefined {
	if (!state || !state.watermark) return undefined;
	if (state.key !== undefined && state.key !== key) return undefined;
	return state;
}

export const DEFAULT_SETTLE_SECONDS = 30;

/**
 * Upper limit of a poll: rows newer than "now minus settle time" wait
 * for the next poll. NetSuite stamps a record when the save starts and makes
 * it visible when the save commits, which can be seconds later (scripts,
 * workflows, imports). Without the limit a poll can move the watermark past a
 * record that is not visible yet, and that record is then never delivered.
 */
/**
 * "Now" on the clock of the record timestamps. SuiteQL compares date columns
 * in the time zone of the session (the integration user), and CURRENT_DATE is
 * in that zone. SYSDATE is the database server's zone: in a sandbox it was 8
 * hours behind the records, which would have held every record back 8 hours.
 */
export const NS_NOW = 'CURRENT_DATE';
/**
 * "Now" on the clock of deletedrecord.deleteddate. That column is not shown in
 * the session's time zone (the table has deleteddateusertz for that): in the
 * same sandbox it was on the SYSDATE clock, 8 hours from CURRENT_DATE.
 */
export const NS_DELETED_NOW = 'SYSDATE';

function settleLimit(column: string, settleSeconds: number | undefined, now: string = NS_NOW): string {
	const seconds = Math.max(0, Math.floor(Number(settleSeconds ?? 0) || 0));
	return seconds > 0 ? ` AND ${column} <= ${now} - ${seconds}/86400` : '';
}

/**
 * The user's extra WHERE conditions. From node version 2 they are wrapped in
 * parentheses: "a = 1 OR b = 2" appended as written would escape the watermark
 * condition and return every "b = 2" row on each poll.
 */
function extraFilter(additionalFilters: string, wrap: boolean): string {
	const text = String(additionalFilters ?? '').trim();
	if (!text) return '';
	if (!wrap) return ` ${text}`;
	const condition = text.replace(/^AND\b\s*/i, '');
	return condition ? ` AND (${condition})` : '';
}

/** Shift a NetSuite-local timestamp by whole hours without involving any time zone */
export function shiftTimestamp(ts: string, hours: number): string {
	const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(ts);
	if (!m) return ts;
	const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + hours * 3600000;
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Common REST transaction record names mapped to the SuiteQL `transaction`
 * table. SuiteQL has no per-type transaction tables: every transaction lives in
 * `transaction` with a `type` code, and its creation column is `createddate`.
 * The type codes are UNVERIFIED against a live account; see VERIFY_IN_SANDBOX.md.
 */
export const TRANSACTION_TYPE_CODES: Record<string, string> = {
	cashSale: 'CashSale',
	creditMemo: 'CustCred',
	customerPayment: 'CustPymt',
	deposit: 'Deposit',
	estimate: 'Estimate',
	expenseReport: 'ExpRept',
	invoice: 'CustInvc',
	itemFulfillment: 'ItemShip',
	itemReceipt: 'ItemRcpt',
	journalEntry: 'Journal',
	purchaseOrder: 'PurchOrd',
	returnAuthorization: 'RtnAuth',
	salesOrder: 'SalesOrd',
	transferOrder: 'TrnfrOrd',
	vendorBill: 'VendBill',
	vendorPayment: 'VendPymt',
};

export const TRANSACTION_TABLE = 'transaction';
export const TRANSACTION_CREATED_FIELD = 'createddate';
export const DEFAULT_CREATED_FIELD = 'datecreated';
export const DEFAULT_MODIFIED_FIELD = 'lastmodifieddate';

export interface TriggerSource {
	table: string;
	typeCode?: string;
	createdField: string;
	modifiedField: string;
}

/**
 * Work out which SuiteQL table and columns to poll for a record type.
 * Version 1 always polls a table named after the record type. Version 2 maps
 * common transaction record names to the `transaction` table. Date fields the
 * user sets explicitly always win.
 */
export function resolveTriggerSource(
	recordType: string,
	overrides: { createdField?: string; modifiedField?: string },
	typeVersion: number,
): TriggerSource {
	const created = (overrides.createdField || '').trim();
	const modified = (overrides.modifiedField || '').trim();
	const typeCode = typeVersion >= 2 ? lookupTransactionTypeCode(recordType) : undefined;
	if (typeCode) {
		return {
			table: TRANSACTION_TABLE,
			typeCode,
			createdField: created || TRANSACTION_CREATED_FIELD,
			modifiedField: modified || DEFAULT_MODIFIED_FIELD,
		};
	}
	return {
		table: recordType,
		createdField: created || DEFAULT_CREATED_FIELD,
		modifiedField: modified || DEFAULT_MODIFIED_FIELD,
	};
}

export function lookupTransactionTypeCode(recordType: string): string | undefined {
	if (Object.prototype.hasOwnProperty.call(TRANSACTION_TYPE_CODES, recordType)) {
		return TRANSACTION_TYPE_CODES[recordType];
	}
	const lower = recordType.toLowerCase();
	const key = Object.keys(TRANSACTION_TYPE_CODES).find((k) => k.toLowerCase() === lower);
	return key ? TRANSACTION_TYPE_CODES[key] : undefined;
}

function typeCodeFilter(typeCode: string | undefined, alias: string): string {
	return typeCode ? `${alias}type = '${typeCode.replace(/'/g, "''")}'` : '';
}

export function buildBaselineQuery(recordType: string, watermarkField: string, typeCode?: string): string {
	if (!typeCode) {
		return `SELECT TO_CHAR(MAX(${watermarkField}), '${NS_TS_FORMAT}') AS ${WM_COLUMN} FROM ${recordType}`;
	}
	return (
		`SELECT TO_CHAR(MAX(t.${watermarkField}), '${NS_TS_FORMAT}') AS ${WM_COLUMN} ` +
		`FROM ${recordType} t WHERE ${typeCodeFilter(typeCode, 't.')}`
	);
}

/** The last row of a trigger page: the next page starts after it */
export interface TriggerCursor {
	watermark: string;
	id: string;
}

const TS_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** The cursor for the row, or undefined when the row cannot be continued from */
export function triggerCursorOf(row: IDataObject | undefined): TriggerCursor | undefined {
	const watermark = String(row?.[WM_COLUMN] ?? '');
	const id = String(row?.[WM_ID_COLUMN] ?? '');
	return TS_PATTERN.test(watermark) && /^\d+$/.test(id) ? { watermark, id } : undefined;
}

/** Rows that sort after the cursor in (timestamp, id) order */
function afterCursor(wmColumn: string, idColumn: string, after: TriggerCursor): string {
	if (!TS_PATTERN.test(after.watermark) || !/^\d+$/.test(after.id)) {
		throw new Error('Invalid trigger cursor');
	}
	const at = `TO_DATE('${after.watermark}', '${NS_TS_FORMAT}')`;
	return `(${wmColumn} > ${at} OR (${wmColumn} = ${at} AND ${idColumn} > ${after.id}))`;
}

/** Default margin, in seconds, between created and modified before a record counts as updated */
export const DEFAULT_UPDATED_GRACE_SECONDS = 5;

export function buildTriggerQuery(opts: {
	recordType: string;
	event: string;
	fields: string;
	dateCreatedField: string;
	dateModifiedField: string;
	additionalFilters: string;
	watermark: string;
	/** SuiteQL transaction type code, when polling the transaction table */
	typeCode?: string;
	/** Node version; 2+ uses the corrected "updated" definition */
	typeVersion?: number;
	/** Continue after this row instead of starting at the watermark */
	after?: TriggerCursor;
	/** v2 "updated": the modified time must be this many seconds after the created time */
	updatedGraceSeconds?: number;
	/** Leave rows newer than NetSuite's clock minus this many seconds for the next poll */
	settleSeconds?: number;
}): string {
	const wmField = opts.event === 'created' ? opts.dateCreatedField : opts.dateModifiedField;
	const since = `TO_DATE('${opts.watermark}', '${NS_TS_FORMAT}')`;
	const selected = opts.fields.trim() === '*' || !opts.fields.trim() ? 't.*' : opts.fields;
	let where = opts.after ? afterCursor(`t.${wmField}`, 't.id', opts.after) : `t.${wmField} >= ${since}`;
	if (opts.typeCode) {
		where += ` AND ${typeCodeFilter(opts.typeCode, 't.')}`;
	}
	if (opts.event === 'updated') {
		if ((opts.typeVersion ?? 1) >= 2) {
			// Modified after it was created, however old the creation is. The v1
			// form (created before the watermark) dropped records created after
			// the watermark and edited before the next poll.
			// NetSuite can stamp a new record's modified time a second or more
			// after its created time (seen in a sandbox: 1 second), so "after"
			// needs a margin or brand-new records count as updated.
			const grace = Math.max(0, Math.floor(Number(opts.updatedGraceSeconds ?? DEFAULT_UPDATED_GRACE_SECONDS) || 0));
			const created = grace > 0 ? `t.${opts.dateCreatedField} + ${grace}/86400` : `t.${opts.dateCreatedField}`;
			where += ` AND t.${opts.dateModifiedField} > ${created}`;
		} else {
			where += ` AND t.${opts.dateCreatedField} < ${since}`;
		}
	}
	where += settleLimit(`t.${wmField}`, opts.settleSeconds);
	where += extraFilter(opts.additionalFilters, (opts.typeVersion ?? 1) >= 2);
	return (
		`SELECT ${selected}, t.id AS ${WM_ID_COLUMN}, TO_CHAR(t.${wmField}, '${NS_TS_FORMAT}') AS ${WM_COLUMN} ` +
		`FROM ${opts.recordType} t WHERE ${where} ORDER BY t.${wmField}, t.id`
	);
}

// ---------------------------------------------------------------------------
// Deleted records (trigger event "Record Deleted")
//
// SuiteQL exposes deletions in the `deletedrecord` table. Its column names are
// UNVERIFIED against a live account and kept here, in one place, so a sandbox
// check can correct them without touching the query logic.
// ---------------------------------------------------------------------------

export const DELETED_RECORD_TABLE = 'deletedrecord';
export const DELETED_RECORD_COLUMNS = {
	deletedDate: 'deleteddate',
	recordId: 'recordid',
	recordType: 'recordtypeid',
	type: 'type',
	name: 'name',
} as const;

function sqlString(value: string): string {
	return `'${String(value).replace(/'/g, "''")}'`;
}

/** WHERE fragment selecting deletions of one record type (case-insensitive) */
export function buildDeletedTypeFilter(recordType: string): string {
	return `UPPER(t.${DELETED_RECORD_COLUMNS.recordType}) = UPPER(${sqlString(recordType)})`;
}

export function buildDeletedBaselineQuery(recordType: string): string {
	const c = DELETED_RECORD_COLUMNS;
	return (
		`SELECT TO_CHAR(MAX(t.${c.deletedDate}), '${NS_TS_FORMAT}') AS ${WM_COLUMN} ` +
		`FROM ${DELETED_RECORD_TABLE} t WHERE ${buildDeletedTypeFilter(recordType)}`
	);
}

export function buildDeletedRecordQuery(opts: {
	recordType: string;
	fields: string;
	additionalFilters: string;
	watermark: string;
	/** Continue after this row instead of starting at the watermark */
	after?: TriggerCursor;
	/** Leave rows newer than NetSuite's clock minus this many seconds for the next poll */
	settleSeconds?: number;
}): string {
	const c = DELETED_RECORD_COLUMNS;
	const since = `TO_DATE('${opts.watermark}', '${NS_TS_FORMAT}')`;
	const selected = opts.fields.trim() === '*' || !opts.fields.trim() ? 't.*' : opts.fields;
	const start = opts.after
		? afterCursor(`t.${c.deletedDate}`, `t.${c.recordId}`, opts.after)
		: `t.${c.deletedDate} >= ${since}`;
	let where = `${start} AND ${buildDeletedTypeFilter(opts.recordType)}`;
	where += settleLimit(`t.${c.deletedDate}`, opts.settleSeconds, NS_DELETED_NOW);
	where += extraFilter(opts.additionalFilters, true);
	return (
		`SELECT ${selected}, t.${c.recordId} AS ${WM_ID_COLUMN}, TO_CHAR(t.${c.deletedDate}, '${NS_TS_FORMAT}') AS ${WM_COLUMN} ` +
		`FROM ${DELETED_RECORD_TABLE} t WHERE ${where} ORDER BY t.${c.deletedDate}, t.${c.recordId}`
	);
}

/**
 * Drop rows already emitted on the previous watermark second, strip helper
 * columns, and compute the state for the next poll.
 */
export function applyWatermark(
	rows: IDataObject[],
	state: TriggerState,
): { items: IDataObject[]; next: TriggerState } {
	const seen = new Set(state.boundaryIds);
	let watermark = state.watermark;
	let boundary = new Set(state.boundaryIds);
	const items: IDataObject[] = [];

	for (const row of rows) {
		const wm = String(row[WM_COLUMN] ?? '');
		const id = String(row[WM_ID_COLUMN] ?? '');
		if (wm === state.watermark && seen.has(id)) continue;
		// Never go back: a row older than the watermark was delivered by an earlier poll
		if (wm < state.watermark) continue;

		if (wm > watermark) {
			watermark = wm;
			boundary = new Set();
		}
		if (wm === watermark) boundary.add(id);

		const item = { ...row };
		delete item[WM_COLUMN];
		delete item[WM_ID_COLUMN];
		delete item.links;
		items.push(item);
	}

	return {
		items,
		next: { watermark, boundaryIds: [...boundary], ...(state.key !== undefined ? { key: state.key } : {}) },
	};
}

export const TRIGGER_PAGE_SIZE = 1000;

/**
 * Read every row of a trigger query.
 *
 * Pages continue after the last row read (timestamp, then ID) instead of by
 * offset. With an offset, a record that is edited or deleted while the pages
 * are read moves the rows behind it, so one row is skipped and, because the
 * watermark then passes it, never delivered. A page whose last row has no
 * usable timestamp and whole-number ID falls back to the offset.
 */
export async function collectTriggerRows(
	fetchPage: (query: string, limit: number, offset: number) => Promise<{ items: IDataObject[]; hasMore: boolean }>,
	buildQuery: (after?: TriggerCursor) => string,
	opts: { pageSize?: number; maxPages?: number } = {},
): Promise<{ rows: IDataObject[]; truncated: boolean; pages: number; lastQuery: string }> {
	const pageSize = opts.pageSize ?? TRIGGER_PAGE_SIZE;
	const maxPages = opts.maxPages ?? MAX_PAGES;
	const rows: IDataObject[] = [];
	const seen = new Set<string>();
	let query = buildQuery();
	let offset = 0;
	let pages = 0;
	let more = true;
	while (more && pages < maxPages) {
		pages++;
		const page = await fetchPage(query, pageSize, offset);
		let added = 0;
		for (const row of page.items) {
			const key = `${String(row[WM_COLUMN] ?? '')}|${String(row[WM_ID_COLUMN] ?? '')}`;
			if (seen.has(key)) continue;
			seen.add(key);
			rows.push(row);
			added++;
		}
		more = page.hasMore && page.items.length > 0 && added > 0;
		if (!more) break;
		const cursor = triggerCursorOf(page.items[page.items.length - 1]);
		if (cursor) {
			query = buildQuery(cursor);
			offset = 0;
		} else {
			offset += page.items.length;
		}
	}
	return { rows, truncated: more, pages, lastQuery: query };
}

// ---------------------------------------------------------------------------
// SuiteQL parameters
//
// The SuiteQL REST endpoint takes the query as one string and has no bind
// parameters. Values that come from workflow data are therefore written into
// the query as literals here, in one place, so a quote in a value cannot end
// the string and change the query.
// ---------------------------------------------------------------------------

export type SuiteQLParameterType = 'text' | 'number' | 'boolean';

type LiteralResult = { text: string } | { problem: string };

function toLiteral(value: unknown, type: SuiteQLParameterType): LiteralResult {
	if (Array.isArray(value)) {
		if (value.length === 0) return { problem: 'a list parameter must have at least one value' };
		const parts: string[] = [];
		for (const v of value) {
			const r = Array.isArray(v) ? { problem: 'a list parameter must not contain a list' } : toLiteral(v, type);
			if ('problem' in r) return r;
			parts.push(r.text);
		}
		return { text: `(${parts.join(', ')})` };
	}
	if (value === null || value === undefined) return { text: 'NULL' };
	if (typeof value === 'object') {
		return { problem: 'a parameter must be text, a number, true / false, or a list of those' };
	}
	if (type === 'number') {
		const text = String(value).trim();
		if (!/^-?\d+(\.\d+)?$/.test(text)) return { problem: `"${text.slice(0, 40)}" is not a number` };
		return { text };
	}
	if (type === 'boolean') {
		const text = String(value).trim().toLowerCase();
		if (['true', 't', '1'].includes(text)) return { text: "'T'" };
		if (['false', 'f', '0'].includes(text)) return { text: "'F'" };
		return { problem: `"${text.slice(0, 40)}" is not true or false` };
	}
	const text = String(value);
	if (text.includes('\u0000')) return { problem: 'a text parameter must not contain a NUL character' };
	return { text: `'${text.replace(/'/g, "''")}'` };
}

/** One value as a SuiteQL literal. An array becomes a list for IN ?. */
export function suiteQLLiteral(value: unknown, type: SuiteQLParameterType = 'text'): string {
	const r = toLiteral(value, type);
	if ('problem' in r) throw new Error(r.problem);
	return r.text;
}

/**
 * Replace each ? in the query with the matching value as a literal. A ? inside
 * a quoted string, a quoted name or a comment is left alone. The number of
 * placeholders must match the number of values.
 */
export function bindSuiteQLParameters(
	query: string,
	parameters: Array<{ value: unknown; type?: SuiteQLParameterType }>,
): string {
	let out = '';
	let used = 0;
	let i = 0;
	const copyUntil = (end: string, from: number, doubled: boolean): number => {
		let j = from;
		while (j < query.length) {
			if (query.startsWith(end, j)) {
				if (doubled && query[j + 1] === end) {
					j += 2;
					continue;
				}
				return j + end.length;
			}
			j++;
		}
		return query.length;
	};
	while (i < query.length) {
		const ch = query[i];
		let end = -1;
		if (ch === "'" || ch === '"') end = copyUntil(ch, i + 1, true);
		else if (query.startsWith('--', i)) end = copyUntil('\n', i + 2, false);
		else if (query.startsWith('/*', i)) end = copyUntil('*/', i + 2, false);
		if (end >= 0) {
			out += query.slice(i, end);
			i = end;
			continue;
		}
		if (ch === '?') {
			if (used >= parameters.length) {
				throw new Error(`The query has more ? placeholders than the ${parameters.length} parameter(s) given`);
			}
			const r = toLiteral(parameters[used].value, parameters[used].type ?? 'text');
			if ('problem' in r) throw new Error(`Query parameter ${used + 1}: ${r.problem}`);
			out += r.text;
			used++;
		} else {
			out += ch;
		}
		i++;
	}
	if (used < parameters.length) {
		throw new Error(`${parameters.length} parameter(s) given, but the query has ${used} ? placeholder(s)`);
	}
	return out;
}

// ---------------------------------------------------------------------------

export function formatNetSuiteDate(date: Date): string {
	const mm = String(date.getMonth() + 1).padStart(2, '0');
	const dd = String(date.getDate()).padStart(2, '0');
	const yyyy = date.getFullYear();
	const hh = String(date.getHours()).padStart(2, '0');
	const mi = String(date.getMinutes()).padStart(2, '0');
	const ss = String(date.getSeconds()).padStart(2, '0');
	return `${mm}/${dd}/${yyyy} ${hh}:${mi}:${ss}`;
}

// ---------------------------------------------------------------------------
// Error inspection
//
// n8n wraps request failures in NodeApiError: the HTTP status is in httpCode
// (a string), the parsed body in context.data, the original axios-style error
// (with response.status / headers / data) in cause, and sometimes the body as
// a JSON string in description. Bare errors carry response directly. Every
// helper below checks all of these.
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyError = any;

function asObject(value: unknown): IDataObject | undefined {
	if (value && typeof value === 'object' && !Array.isArray(value)) return value as IDataObject;
	if (typeof value === 'string') {
		const text = value.trim();
		if (text.startsWith('{')) {
			try {
				const parsed = JSON.parse(text) as unknown;
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as IDataObject;
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

/** The NetSuite error body, from whichever property n8n put it in */
export function extractErrorBody(error: unknown): IDataObject | undefined {
	const err = (error ?? {}) as AnyError;
	const candidates = [
		err.response?.data,
		err.cause?.response?.data,
		err.context?.data,
		err.description,
		err.response?.body,
		err.cause?.response?.body,
		err.error,
	];
	for (const candidate of candidates) {
		const body = asObject(candidate);
		if (body && (body['o:errorDetails'] || body.title || body.status || body.type || body.error)) return body;
	}
	return undefined;
}

/** HTTP status as a number, or undefined for network errors */
export function extractStatusCode(error: unknown): number | undefined {
	const err = (error ?? {}) as AnyError;
	const candidates = [
		err.response?.status,
		err.cause?.response?.status,
		err.httpCode,
		err.statusCode,
		err.cause?.statusCode,
		err.cause?.status,
		err.status,
	];
	for (const candidate of candidates) {
		const n = typeof candidate === 'number' ? candidate : Number.parseInt(String(candidate ?? ''), 10);
		if (Number.isInteger(n) && n >= 100 && n <= 599 && String(candidate).trim() === String(n)) return n;
	}
	return undefined;
}

export function extractResponseHeaders(error: unknown): Record<string, unknown> | undefined {
	const err = (error ?? {}) as AnyError;
	const headers = err.response?.headers ?? err.cause?.response?.headers;
	if (!headers || typeof headers !== 'object') return undefined;
	if (typeof headers.toJSON === 'function') return headers.toJSON() as Record<string, unknown>;
	return headers as Record<string, unknown>;
}

/** All `o:errorCode` values in a NetSuite error body */
export function netSuiteErrorCodes(body: IDataObject | undefined): string[] {
	if (!body) return [];
	const codes: string[] = [];
	const details = body['o:errorDetails'];
	if (Array.isArray(details)) {
		for (const d of details as IDataObject[]) {
			if (d && d['o:errorCode']) codes.push(String(d['o:errorCode']));
		}
	}
	if (body['o:errorCode']) codes.push(String(body['o:errorCode']));
	return codes;
}

const CONCURRENCY_CODES = new Set(['CONCURRENCY_LIMIT_EXCEEDED', 'REQUEST_LIMIT_EXCEEDED', 'SSS_REQUEST_LIMIT_EXCEEDED']);

/**
 * NetSuite refused the request for its concurrency limit, so it did not run.
 * Only the error code field counts, and only on HTTP 429 or 400. A search of
 * the whole message is not safe: a Restlet that created a record and then
 * reports "... SSS_REQUEST_LIMIT_EXCEEDED" from its own outbound call in a
 * 500 response would be sent again, and the record created twice.
 */
export function isConcurrencyError(error: unknown): boolean {
	const status = extractStatusCode(error);
	if (status !== 429 && status !== 400) return false;
	const body = extractErrorBody(error);
	const codes = netSuiteErrorCodes(body);
	const restlet = body?.error;
	if (restlet && typeof restlet === 'object' && (restlet as IDataObject).code) {
		codes.push(String((restlet as IDataObject).code));
	}
	return codes.some((code) => CONCURRENCY_CODES.has(code.trim().toUpperCase()));
}

const NETWORK_ERROR_CODES = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'ECONNABORTED',
	'ETIMEDOUT',
	'ESOCKETTIMEDOUT',
	'EPIPE',
	'EAI_AGAIN',
	'ENETUNREACH',
	'EHOSTUNREACH',
	'ERR_SOCKET_CONNECTION_TIMEOUT',
	'UND_ERR_SOCKET',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
	'UND_ERR_BODY_TIMEOUT',
]);

/** A transport failure with no HTTP response (never an abort / cancellation) */
export function isNetworkError(error: unknown): boolean {
	if (extractStatusCode(error) !== undefined) return false;
	const err = (error ?? {}) as AnyError;
	const codes = [err.code, err.cause?.code, err.cause?.cause?.code, err.httpCode].map((c) => String(c ?? ''));
	if (codes.some((c) => c === 'ERR_CANCELED' || c === 'ABORT_ERR')) return false;
	if (err.name === 'AbortError' || err.cause?.name === 'AbortError') return false;
	return codes.some((c) => NETWORK_ERROR_CODES.has(c));
}

// ---------------------------------------------------------------------------
// Error messages
// ---------------------------------------------------------------------------

const STATUS_HINTS: Record<number, string> = {
	400: "Check that field names and values match NetSuite's expected format for this record type.",
	401: 'Authentication failed. Check the Account ID, Consumer Key, Certificate ID and private key, and that the certificate mapping in OAuth 2.0 Client Credentials Setup is active.',
	403: 'The role mapped to this certificate is missing a permission this request needs.',
	404: 'Record or resource not found. Verify the record type and ID exist in your NetSuite account.',
	429: 'NetSuite rejected the request because the account concurrency limit was reached.',
};

export function parseNetSuiteError(error: unknown): string {
	const err = (error ?? {}) as AnyError;
	let errorMessage = String(err.message ?? error ?? 'Unknown error');
	const body = extractErrorBody(error);
	if (body) {
		const details = body['o:errorDetails'];
		if (Array.isArray(details) && details.length > 0) {
			errorMessage = (details as IDataObject[])
				.map((d) => `${String(d['o:errorCode'] ?? 'ERROR')}: ${String(d.detail ?? d.message ?? '')}`)
				.join('; ');
		} else if (body.title) {
			errorMessage = `${String(body.title)}: ${String(body.detail ?? body['o:errorCode'] ?? '')}`;
		} else if (typeof body.error === 'object' && body.error && (body.error as IDataObject).message) {
			errorMessage = String((body.error as IDataObject).message);
		}
	}

	const statusCode = extractStatusCode(error);
	const hint = statusCode ? STATUS_HINTS[statusCode] : undefined;
	if (hint && !errorMessage.includes(hint)) errorMessage += ` — ${hint}`;
	return errorMessage;
}

/** What a failed NetSuite request reported, in parts a workflow or a support engineer can use */
export interface NetSuiteErrorInfo {
	/** NetSuite's own text: "CODE: detail", with the field or line when NetSuite names it */
	message: string;
	/** What to check, by HTTP status */
	hint?: string;
	status?: number;
	/** o:errorCode values, or the Restlet's error.code */
	codes: string[];
	/** o:errorPath values: the field or sublist line NetSuite refused */
	paths: string[];
	method?: string;
	/** URL path of the request, without host and query */
	path?: string;
	/** How many times the request was sent */
	attempts?: number;
}

export function describeNetSuiteError(error: unknown, opts: { restlet?: boolean } = {}): NetSuiteErrorInfo {
	const err = (error ?? {}) as AnyError;
	const body = extractErrorBody(error);
	const status = extractStatusCode(error);
	const codes = netSuiteErrorCodes(body);
	const paths: string[] = [];
	let message = String(err.message ?? error ?? 'Unknown error');
	if (body) {
		const details = body['o:errorDetails'];
		const restlet = body.error;
		if (Array.isArray(details) && details.length > 0) {
			message = (details as IDataObject[])
				.map((d) => {
					const path = d['o:errorPath'] ? String(d['o:errorPath']) : '';
					if (path) paths.push(path);
					return `${String(d['o:errorCode'] ?? 'ERROR')}: ${String(d.detail ?? d.message ?? '')}${path ? ` (field: ${path})` : ''}`;
				})
				.join('; ');
		} else if (body.title) {
			message = `${String(body.title)}: ${String(body.detail ?? body['o:errorCode'] ?? '')}`;
		} else if (restlet && typeof restlet === 'object' && (restlet as IDataObject).message) {
			const code = (restlet as IDataObject).code ? String((restlet as IDataObject).code) : '';
			if (code) codes.push(code);
			message = `${code ? `${code}: ` : ''}${String((restlet as IDataObject).message)}`;
		}
	}
	// The 400 and 404 hints describe record requests; a Restlet decides its own meaning for them
	const hint = status && !(opts.restlet && (status === 400 || status === 404)) ? STATUS_HINTS[status] : undefined;
	const sent = err.netSuiteRequest as { method?: string; path?: string; attempts?: number } | undefined;
	return {
		message,
		...(hint ? { hint } : {}),
		...(status !== undefined ? { status } : {}),
		codes: [...new Set(codes)],
		paths,
		...(sent?.method ? { method: sent.method } : {}),
		...(sent?.path ? { path: sent.path } : {}),
		...(sent?.attempts ? { attempts: sent.attempts } : {}),
	};
}

/** URL path only: no host, and no query, because a query can hold data */
function requestPath(url: string | undefined): string {
	try {
		return new URL(String(url)).pathname;
	} catch {
		return '';
	}
}

/** Method, URL path and attempt count, kept on the error */
function noteRequest(failure: unknown, method: string | undefined, url: string | undefined, attempts: number): void {
	if (!failure || typeof failure !== 'object') return;
	const path = requestPath(url);
	Object.defineProperty(failure, 'netSuiteRequest', {
		value: { method: String(method ?? 'GET').toUpperCase(), path, attempts },
		enumerable: false,
		configurable: true,
		writable: true,
	});
}

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

/**
 * NetSuite ends a synchronous REST request after 15 minutes. A shorter limit
 * here could stop a write that NetSuite is still processing.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 16 * 60 * 1000;
export const RETRY_BASE_MS = 1000;
export const RETRY_CAP_MS = 30000;
export const DEFAULT_MAX_RETRIES = 4; // five attempts in total
/** A Retry-After longer than this is not waited for: the request fails instead */
export const RETRY_AFTER_MAX_MS = 5 * 60 * 1000;

/** Retry-After as milliseconds: delta-seconds or an HTTP date */
export function parseRetryAfter(value: string | undefined, nowMs = Date.now()): number | undefined {
	if (value === undefined || value === null) return undefined;
	const text = String(value).trim();
	if (!text) return undefined;
	if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
	const date = Date.parse(text);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, date - nowMs);
}

/** Exponential back-off with jitter: half fixed, half random, capped */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
	const exp = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
	return Math.round(exp / 2 + random() * (exp / 2));
}

export interface RetryDecision {
	retry: boolean;
	delayMs: number;
	reason: string;
}

/**
 * Decide whether a failed request is retried.
 * - 429 and NetSuite concurrency errors: always (NetSuite did not run the request).
 * - 502 / 503 / 504 and network errors: only for idempotent requests, because
 *   the request may already have been processed. A record-create POST or a
 *   Restlet POST is never retried on these: a duplicate transaction is worse
 *   than a failure.
 */
export function getRetryDecision(
	error: unknown,
	opts: { idempotent: boolean; attempt: number; random?: () => number; nowMs?: number },
): RetryDecision {
	const status = extractStatusCode(error);
	let reason = '';
	if (status === 429) reason = 'HTTP 429';
	else if (isConcurrencyError(error)) reason = 'concurrency limit';
	else if (opts.idempotent && (status === 502 || status === 503 || status === 504)) reason = `HTTP ${status}`;
	else if (opts.idempotent && isNetworkError(error)) reason = 'network error';
	if (!reason) return { retry: false, delayMs: 0, reason: 'not retryable' };

	const retryAfter = parseRetryAfter(getHeader(extractResponseHeaders(error), 'retry-after'), opts.nowMs);
	if (retryAfter !== undefined) {
		if (retryAfter > RETRY_AFTER_MAX_MS) {
			return { retry: false, delayMs: 0, reason: `${reason}, Retry-After too long` };
		}
		return { retry: true, delayMs: retryAfter, reason: `${reason}, Retry-After` };
	}
	return { retry: true, delayMs: backoffDelay(opts.attempt, opts.random), reason };
}

export function isIdempotentMethod(method: string | undefined): boolean {
	return ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'].includes(String(method ?? 'GET').toUpperCase());
}

export interface RetryOptions {
	/** Called for each failed attempt, with the number of attempts made so far */
	onFailure?: (failure: unknown, attempts: number) => void;
	/** The execution's cancel signal: when it aborts, waits end and nothing more is sent */
	signal?: AbortSignal;
	/** Retries after the first attempt. 0 disables retrying. */
	maxRetries?: number;
	/** Whether the request may be repeated safely after a 5xx or network error */
	idempotent?: boolean;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
}

/** Run `send`, retrying per getRetryDecision. Pure apart from the injected sleep. */
/** Resolves when the signal aborts; never when there is no signal */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (!signal) return;
		if (signal.aborted) return resolve();
		signal.addEventListener('abort', () => resolve(), { once: true });
	});
}

export class ExecutionCancelledError extends Error {
	constructor() {
		super('The execution was stopped: the NetSuite request was not sent.');
		this.name = 'ExecutionCancelledError';
	}
}

export async function requestWithRetry<T>(send: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
	const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? DEFAULT_MAX_RETRIES));
	const idempotent = opts.idempotent ?? false;
	const wait = opts.sleep ?? sleep;
	const signal = opts.signal;
	for (let attempt = 0; ; attempt++) {
		// A stopped execution sends nothing more: not the first request, not a retry
		if (signal?.aborted) throw new ExecutionCancelledError();
		let failure: unknown;
		try {
			return await send();
		} catch (error) {
			failure = error;
		}
		opts.onFailure?.(failure, attempt + 1);
		// The error is already a NodeApiError from n8n's request helper: rethrow it unchanged.
		if (attempt >= maxRetries) throw failure;
		const decision = getRetryDecision(failure, { idempotent, attempt, random: opts.random });
		if (!decision.retry) throw failure;
		opts.onRetry?.({ attempt: attempt + 1, delayMs: decision.delayMs, reason: decision.reason });
		await Promise.race([wait(decision.delayMs), aborted(signal)]);
	}
}

// ---------------------------------------------------------------------------
// Per-account concurrency limit
//
// NetSuite caps parallel requests per account and answers the excess with
// HTTP 429 and Retry-After: 60, so staying under the cap is far cheaper than
// retrying. The limit is opt-in (credential field Max Concurrent Requests) and
// is shared by every node and execution in this n8n process that uses the
// same account. It cannot see other processes: with queue-mode workers the
// effective total is the limit times the number of workers.
// ---------------------------------------------------------------------------

/** After this long in the queue a request goes ahead anyway, so a stuck request can never block the account */
export const SLOT_WAIT_MAX_MS = 5 * 60 * 1000;
const SLOT_WAIT_STEP_MS = 1000;

export interface ConcurrencyLimit {
	/** Normalized account ID the limit applies to */
	key: string;
	/** Requests allowed in flight at once; 0 or less means no limit */
	max: number;
}

interface AccountSlots {
	active: number;
	waiting: Array<() => void>;
}

const accountSlots = new Map<string, AccountSlots>();

/** Read the limit from a credential; undefined when it is off */
export function concurrencyLimitFor(credentials: IDataObject): ConcurrencyLimit | undefined {
	const max = Math.floor(Number(credentials.maxConcurrentRequests ?? 0));
	if (!Number.isFinite(max) || max < 1) return undefined;
	return { key: normalizeAccountId(String(credentials.accountId ?? '').trim()), max };
}

/** Requests in flight and queued for an account (for tests and logs) */
export function slotUsage(key: string): { active: number; waiting: number } {
	const slots = accountSlots.get(key);
	return { active: slots?.active ?? 0, waiting: slots?.waiting.length ?? 0 };
}

/**
 * Run `fn` while holding one of the account's slots, waiting in arrival order
 * when all are taken. The slot is released whether `fn` succeeds or throws.
 */
export async function withAccountSlot<T>(
	limit: ConcurrencyLimit | undefined,
	fn: () => Promise<T>,
	opts: { maxWaitMs?: number; onTimeout?: (waitedMs: number) => void } = {},
): Promise<T> {
	if (!limit || limit.max < 1) return await fn();
	let slots = accountSlots.get(limit.key);
	if (!slots) {
		slots = { active: 0, waiting: [] };
		accountSlots.set(limit.key, slots);
	}
	const state = slots;
	if (state.active >= limit.max) {
		const maxWaitMs = opts.maxWaitMs ?? SLOT_WAIT_MAX_MS;
		let woken = false;
		let wake: () => void = () => {};
		const turn = new Promise<void>((resolve) => {
			wake = () => {
				woken = true;
				resolve();
			};
		});
		state.waiting.push(wake);
		// Wait in short steps so no long timer outlives the request
		for (let waited = 0; !woken && waited < maxWaitMs; waited += SLOT_WAIT_STEP_MS) {
			await Promise.race([turn, sleep(Math.min(SLOT_WAIT_STEP_MS, maxWaitMs - waited))]);
		}
		if (!woken) {
			// Fail open: take a slot beyond the limit instead of waiting forever
			const at = state.waiting.indexOf(wake);
			if (at >= 0) state.waiting.splice(at, 1);
			state.active++;
			opts.onTimeout?.(maxWaitMs);
		}
	} else {
		state.active++;
	}
	try {
		return await fn();
	} finally {
		const next = state.waiting.shift();
		// Hand the slot straight to the next waiter; otherwise free it
		if (next) next();
		else state.active--;
		if (state.active === 0 && state.waiting.length === 0) accountSlots.delete(limit.key);
	}
}

type RequestContext = IExecuteFunctions | IPollFunctions | ILoadOptionsFunctions;

/**
 * Every NetSuite call from the nodes goes through here: authentication by the
 * credential, plus the retry policy above. `idempotent` defaults from the
 * HTTP method; pass it explicitly for SuiteQL (POST but read-only) and for
 * writes that must never repeat.
 */
export async function netSuiteRequest(
	this: RequestContext,
	options: IHttpRequestOptions,
	retry: { maxRetries?: number; idempotent?: boolean; concurrency?: ConcurrencyLimit } = {},
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
	const idempotent = retry.idempotent ?? isIdempotentMethod(options.method);
	const cancellable = this as { getExecutionCancelSignal?: () => AbortSignal | undefined };
	const signal =
		typeof cancellable.getExecutionCancelSignal === 'function' ? cancellable.getExecutionCancelSignal() : undefined;
	// Without a timeout a hung connection holds the execution and a concurrency slot for ever
	options = { timeout: DEFAULT_REQUEST_TIMEOUT_MS, ...options, ...(signal ? { abortSignal: signal } : {}) };
	return await requestWithRetry(
		// The slot covers one attempt: it is free again while a retry waits
		async () =>
			await withAccountSlot(
				retry.concurrency,
				async () => {
					// One debug line for each attempt: method, URL path, result, time. No query, headers or body.
					const started = Date.now();
					const line = (result: string) =>
						this.logger?.debug?.(
							`NetSuite ${String(options.method ?? 'GET').toUpperCase()} ${requestPath(options.url)} ${result} ${Date.now() - started} ms`,
						);
					const outcome = await Promise.resolve()
						.then(async () => await this.helpers.httpRequestWithAuthentication.call(this, 'netSuiteInvoqApi', options))
						.then(
							(value: unknown) => ({ value }),
							(failure: unknown) => ({ failure: failure ?? new Error('Unknown error') }),
						);
					if ('failure' in outcome) {
						line(`failed (HTTP ${extractStatusCode(outcome.failure) ?? 'none'})`);
						throw outcome.failure;
					}
					line('ok');
					return outcome.value;
				},
				{
					onTimeout: (waitedMs) =>
						this.logger.warn(
							`NetSuite request ${options.method ?? 'GET'} ${options.url} waited ${waitedMs} ms for a free slot and is sent anyway`,
						),
				},
			),
		{
			maxRetries: retry.maxRetries,
			idempotent,
			signal,
			onFailure: (failure, attempts) => noteRequest(failure, options.method, options.url, attempts),
			onRetry: ({ attempt, delayMs, reason }) =>
				this.logger.warn(
					`NetSuite request ${options.method ?? 'GET'} ${options.url} failed (${reason}); retry ${attempt} in ${delayMs} ms`,
				),
		},
	);
}

// ---------------------------------------------------------------------------
// SuiteQL output
// ---------------------------------------------------------------------------

const SAFE_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** 'T'/'F' to booleans and plain decimal strings to numbers when exact */
export function convertSuiteQlValue(value: unknown): unknown {
	if (value === 'T') return true;
	if (value === 'F') return false;
	if (typeof value === 'string' && SAFE_NUMBER.test(value)) {
		const n = Number(value);
		const integerPart = value.replace(/^-/, '').split('.')[0];
		if (Number.isFinite(n) && Number(integerPart) <= Number.MAX_SAFE_INTEGER) {
			// Only when the conversion round-trips (no lost precision in the decimals)
			if (!value.includes('.') || String(n) === value.replace(/0+$/, '').replace(/\.$/, '')) return n;
		}
	}
	return value;
}

export function shapeSuiteQlRow(row: IDataObject, opts: { stripLinks: boolean; convertTypes: boolean }): IDataObject {
	const out: IDataObject = {};
	for (const [key, value] of Object.entries(row)) {
		if (opts.stripLinks && key === 'links') continue;
		out[key] = opts.convertTypes ? (convertSuiteQlValue(value) as IDataObject[string]) : value;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Fallback record types
// ---------------------------------------------------------------------------

export const FALLBACK_RECORD_TYPES: INodePropertyOptions[] = [
	{ name: 'Contact', value: 'contact' },
	{ name: 'Credit Memo', value: 'creditMemo' },
	{ name: 'Customer', value: 'customer' },
	{ name: 'Deposit', value: 'deposit' },
	{ name: 'Employee', value: 'employee' },
	{ name: 'Estimate', value: 'estimate' },
	{ name: 'Expense Report', value: 'expenseReport' },
	{ name: 'Invoice', value: 'invoice' },
	{ name: 'Item', value: 'item' },
	{ name: 'Item Fulfillment', value: 'itemFulfillment' },
	{ name: 'Journal Entry', value: 'journalEntry' },
	{ name: 'Opportunity', value: 'opportunity' },
	{ name: 'Payment', value: 'customerPayment' },
	{ name: 'Purchase Order', value: 'purchaseOrder' },
	{ name: 'Return Authorization', value: 'returnAuthorization' },
	{ name: 'Sales Order', value: 'salesOrder' },
	{ name: 'Task', value: 'task' },
	{ name: 'Transfer Order', value: 'transferOrder' },
	{ name: 'Vendor', value: 'vendor' },
	{ name: 'Vendor Bill', value: 'vendorBill' },
];

// ---------------------------------------------------------------------------
// Shared load options
// ---------------------------------------------------------------------------

// The metadata catalog lists every record type in the account and can take
// several seconds. Cache it per account so the picker opens instantly after
// the first load, and share one in-flight request between concurrent callers.
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const catalogCache = new Map<string, { at: number; types: string[] }>();
const catalogInFlight = new Map<string, Promise<string[]>>();

async function fetchCatalog(
	context: ILoadOptionsFunctions,
	accountId: string,
	concurrency?: ConcurrencyLimit,
): Promise<string[]> {
	const response = (await netSuiteRequest.call(
		context,
		{
			method: 'GET',
			url: `${buildSuiteTalkBaseUrl(accountId)}/record/v1/metadata-catalog`,
			headers: { Prefer: 'transient' },
		},
		{ concurrency },
	)) as IDataObject;
	const names = ((response?.items as Array<{ name?: string }>) || [])
		.map((item) => item.name)
		.filter((name): name is string => Boolean(name));
	return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

export async function getRecordTypeNames(context: ILoadOptionsFunctions): Promise<string[]> {
	const credentials = await context.getCredentials('netSuiteInvoqApi');
	const accountId = normalizeAccountId(credentials.accountId as string);

	const cached = catalogCache.get(accountId);
	if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.types;

	let pending = catalogInFlight.get(accountId);
	if (!pending) {
		pending = fetchCatalog(context, accountId, concurrencyLimitFor(credentials))
			.then((types) => {
				if (types.length) catalogCache.set(accountId, { at: Date.now(), types });
				return types;
			})
			.finally(() => catalogInFlight.delete(accountId));
		catalogInFlight.set(accountId, pending);
	}

	try {
		const types = await pending;
		if (types.length) return types;
	} catch (error) {
		context.logger.warn('Failed to load NetSuite record types from metadata catalog, using fallback list', {
			error: (error as Error).message,
		});
	}
	return FALLBACK_RECORD_TYPES.map((t) => t.value as string);
}

/** listSearch handler for the Record Type picker: cached, filtered as the user types */
export async function searchRecordTypes(
	this: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	const types = await getRecordTypeNames(this);
	const needle = (filter || '').toLowerCase().trim();
	const matches = needle ? types.filter((t) => t.toLowerCase().includes(needle)) : types;
	return { results: matches.map((t) => ({ name: t, value: t })) };
}

/** Record Type picker shared by the NetSuite node and trigger */
export function recordTypeProperty(
	description: string,
	displayOptions?: INodeProperties['displayOptions'],
): INodeProperties {
	return {
		displayName: 'Record Type',
		name: 'recordType',
		type: 'resourceLocator',
		default: { mode: 'list', value: 'customer', cachedResultName: 'customer' },
		required: true,
		description,
		...(displayOptions ? { displayOptions } : {}),
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: { searchListMethod: 'searchRecordTypes', searchable: true },
			},
			{
				displayName: 'By ID',
				name: 'id',
				type: 'string',
				placeholder: 'e.g. salesOrder or customrecord_project',
			},
		],
	};
}

// ---------------------------------------------------------------------------
// SuiteQL template queries
// ---------------------------------------------------------------------------

export const SUITEQL_TEMPLATES: Record<string, string> = {
	custom: '',
	activeCustomers:
		"SELECT id, companyname, email, phone, datecreated FROM customer WHERE isinactive = 'F' ORDER BY companyname",
	recentSalesOrders:
		"SELECT id, tranid, entity, trandate, status, foreigntotal FROM transaction WHERE type = 'SalesOrd' AND trandate >= SYSDATE - 30 ORDER BY trandate DESC",
	openInvoices:
		"SELECT id, tranid, entity, trandate, duedate, foreigntotal, status FROM transaction WHERE type = 'CustInvc' AND status != 'CustInvc:B' ORDER BY duedate",
	inventoryLevels:
		'SELECT item.id, item.itemid, item.displayname, item.quantityonhand, item.quantityavailable FROM item WHERE item.quantityonhand IS NOT NULL ORDER BY item.itemid',
	employeeDirectory:
		"SELECT id, firstname, lastname, email, title, department FROM employee WHERE isinactive = 'F' ORDER BY lastname, firstname",
	recentVendorBills:
		"SELECT id, tranid, entity, trandate, foreigntotal FROM transaction WHERE type = 'VendBill' AND trandate >= SYSDATE - 30 ORDER BY trandate DESC",
};

// ---------------------------------------------------------------------------
// JSON parameters
// ---------------------------------------------------------------------------

/**
 * Read a JSON parameter that may arrive as a string (typed by the user) or as
 * an already-parsed value (an expression such as `={{ $json }}`). Throws a
 * plain Error with a readable message; callers wrap it with the item index.
 */
export function parseJsonInput(
	value: unknown,
	label: string,
	options: { allowArray?: boolean } = {},
): IDataObject | IDataObject[] {
	let parsed: unknown = value;
	if (value === undefined || value === null) return {};
	if (typeof value === 'string') {
		const text = value.trim();
		if (!text) return {};
		let parseError: string | undefined;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			parseError = (error as Error).message;
		}
		if (parseError !== undefined) {
			const preview = text.length > 100 ? `${text.slice(0, 100)}...` : text;
			throw new Error(`Invalid JSON in ${label}: ${parseError}. Value: ${preview}`);
		}
	}
	if (Array.isArray(parsed)) {
		if (options.allowArray) return parsed as IDataObject[];
		throw new Error(`${label} must be a JSON object, not an array`);
	}
	if (parsed === null || typeof parsed !== 'object') {
		throw new Error(`${label} must be a JSON object, got ${parsed === null ? 'null' : typeof parsed}`);
	}
	return parsed as IDataObject;
}

// ---------------------------------------------------------------------------
// Record URL helpers
// ---------------------------------------------------------------------------

/** Path segment for a record reference: an internal ID, or `eid:<external id>` */
export function encodeRecordRef(id: string): string {
	const value = String(id);
	if (value.startsWith('eid:')) return `eid:${encodeURIComponent(value.slice(4))}`;
	return encodeURIComponent(value);
}

/** Query string for write options: replace=<sublists> and replaceSelectedFields=true */
export function buildWriteQs(options: { replaceSublists?: string; replaceSelectedFields?: boolean }): IDataObject {
	const qs: IDataObject = {};
	const sublists = String(options.replaceSublists ?? '')
		.split(',')
		.map((name) => name.trim())
		.filter(Boolean);
	if (sublists.length) qs.replace = sublists.join(',');
	if (options.replaceSelectedFields) qs.replaceSelectedFields = 'true';
	return qs;
}

/**
 * Whether sending the same upsert (PUT eid:) twice gives the same record.
 * A sublist in the body breaks that: the first PUT creates the record, the
 * second is an update, and an update adds the lines again unless the sublist
 * is named in "Replace Sublists". Such a request is not sent again after a
 * failure that leaves the result unknown (502/503/504, network error).
 */
export function isRepeatableUpsert(body: unknown, replaceSublists: unknown): boolean {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return true;
	const replaced = new Set(
		String(replaceSublists ?? '')
			.split(',')
			.map((name) => name.trim().toLowerCase())
			.filter(Boolean),
	);
	for (const [name, value] of Object.entries(body as IDataObject)) {
		const lines = value && typeof value === 'object' && !Array.isArray(value) ? (value as IDataObject).items : undefined;
		if (Array.isArray(lines) && lines.length > 0 && !replaced.has(name.toLowerCase())) return false;
	}
	return true;
}

/** The request failed without telling whether NetSuite processed it */
export function isUnknownOutcome(error: unknown): boolean {
	const status = extractStatusCode(error);
	return status === 502 || status === 503 || status === 504 || isNetworkError(error);
}

/** v1 sends record IDs as typed; refuse the characters that would change the URL */
export function assertPathValue(value: string, label: string): string {
	const text = String(value ?? '');
	if (/[/?#\\\s]/.test(text)) {
		throw new Error(`${label} is not valid: it must not contain /, ?, #, \\ or spaces.`);
	}
	return text;
}

export function buildTransformPath(fromType: string, id: string, toType: string): string {
	return `${fromType}/${encodeRecordRef(id)}/!transform/${toType}`;
}

/** Upsert path. v1 kept its historical `{field}={value}` form; v2 uses `eid:{value}` */
export function buildUpsertPath(
	recordType: string,
	externalIdValue: string,
	typeVersion: number,
	externalIdField = 'externalid',
): string {
	if (typeVersion >= 2) return `${recordType}/eid:${encodeURIComponent(externalIdValue)}`;
	return `${recordType}/${externalIdField}=${externalIdValue}`;
}

// ---------------------------------------------------------------------------
// Write responses (POST / PATCH / PUT return 204 + Location, no body)
// ---------------------------------------------------------------------------

export interface FullResponse {
	body?: unknown;
	headers?: Record<string, unknown>;
	statusCode?: number;
}

export function getHeader(headers: Record<string, unknown> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === wanted) {
			if (Array.isArray(value)) return value.length ? String(value[0]) : undefined;
			return value === undefined || value === null ? undefined : String(value);
		}
	}
	return undefined;
}

/** Last path segment of a Location header, decoded, without query string */
export function extractIdFromLocation(location: string | undefined): string | undefined {
	if (!location) return undefined;
	const path = location.split(/[?#]/)[0].replace(/\/+$/, '');
	const segment = path.slice(path.lastIndexOf('/') + 1);
	if (!segment) return undefined;
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

export function buildWriteResult(response: unknown, fallbackId?: string): IDataObject {
	const res = (response ?? {}) as FullResponse;
	const location = getHeader(res.headers, 'location');
	const id = extractIdFromLocation(location) ?? fallbackId ?? null;
	return { success: true, id, location: location ?? null };
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

/** NetSuite's maximum page size for SuiteQL and record collections */
export const NETSUITE_MAX_PAGE_SIZE = 1000;

/**
 * Page size for a request. One size is used for every page of a run, so each
 * offset is a multiple of the page size; the last page is trimmed instead.
 */
export function pageSizeFor(returnAll: boolean, limit: number): number {
	if (returnAll) return NETSUITE_MAX_PAGE_SIZE;
	const n = Math.floor(Number(limit));
	if (!Number.isFinite(n) || n < 1) return 1;
	return Math.min(NETSUITE_MAX_PAGE_SIZE, n);
}

export interface Page {
	items: IDataObject[];
	hasMore: boolean;
	/** Row count NetSuite reports for the whole query, when it sends one */
	totalResults?: number;
}

/**
 * NetSuite serves at most this many rows of one SuiteQL query. At the last
 * page it answers hasMore: false although totalResults is larger, and any
 * further offset is rejected (observed in a sandbox, see VERIFY_IN_SANDBOX.md).
 */
export const SUITEQL_MAX_ROWS = 100000;

export interface CollectResult {
	items: IDataObject[];
	/** The page cap stopped the loop while more data existed */
	truncated: boolean;
	/** NetSuite said "no more pages" although totalResults is larger than what it served */
	capped: boolean;
	totalResults?: number;
	pages: number;
}

/**
 * Fetch pages until `limit` rows are collected (or all rows with returnAll),
 * the API reports no more data, or `maxPages` is reached.
 */
export async function collectPages(
	fetchPage: (limit: number, offset: number) => Promise<Page>,
	opts: { returnAll: boolean; limit: number; maxPages?: number; rowCap?: number },
): Promise<CollectResult> {
	const pageSize = pageSizeFor(opts.returnAll, opts.limit);
	const rowCap = opts.rowCap ?? SUITEQL_MAX_ROWS;
	const target = opts.returnAll ? Infinity : Math.max(1, Math.floor(Number(opts.limit)) || 1);
	const maxPages = opts.maxPages ?? MAX_PAGES;
	const items: IDataObject[] = [];
	let offset = 0;
	let pages = 0;
	let totalResults: number | undefined;
	for (;;) {
		if (pages >= maxPages) return { items, truncated: true, capped: false, totalResults, pages };
		pages++;
		const page = await fetchPage(pageSize, offset);
		if (page.totalResults !== undefined && Number.isFinite(page.totalResults)) totalResults = page.totalResults;
		items.push(...page.items);
		if (items.length >= target) {
			items.length = target;
			return { items, truncated: false, capped: false, totalResults, pages };
		}
		if (!page.hasMore || page.items.length === 0) {
			// Only at the cap: below it a smaller count just means rows were
			// deleted while paging.
			const capped = totalResults !== undefined && totalResults > items.length && items.length >= rowCap;
			return { items, truncated: false, capped, totalResults, pages };
		}
		offset += page.items.length;
	}
}

/** totalResults of a NetSuite list response as a number, if present */
export function readTotalResults(response: IDataObject): number | undefined {
	if (response.totalResults === undefined || response.totalResults === null) return undefined;
	const n = Number(response.totalResults);
	return Number.isFinite(n) ? n : undefined;
}

// ---------------------------------------------------------------------------
// Key-based paging for SuiteQL results beyond SUITEQL_MAX_ROWS
// ---------------------------------------------------------------------------

const KEY_COLUMN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEY_VALUE_PATTERN = /^-?(0|[1-9]\d*)$/;

/** How a problem with the key column is raised; the node passes a NodeOperationError thrower */
export type KeyFailure = (message: string) => never;
const failWithError: KeyFailure = (message) => {
	throw new Error(message);
};

/**
 * Wrap a query so its rows come ordered by `keyColumn`, optionally only the
 * rows after `after`. The key must be a unique whole-number column of the
 * query's result, such as the internal ID.
 */
export function buildKeysetQuery(
	query: string,
	keyColumn: string,
	after?: string | number,
	fail: KeyFailure = failWithError,
): string {
	const key = String(keyColumn).trim();
	if (!KEY_COLUMN_PATTERN.test(key)) {
		return fail(`Page By Column must be a plain column name of the query's result (got "${keyColumn}")`);
	}
	const inner = String(query).trim().replace(/\s*;+\s*$/, '');
	let where = '';
	if (after !== undefined) {
		if (!KEY_VALUE_PATTERN.test(String(after))) {
			return fail(`Page By Column "${key}" must hold whole numbers; found "${String(after)}"`);
		}
		where = ` WHERE ns_page.${key} > ${String(after)}`;
	}
	return `SELECT * FROM (${inner}) ns_page${where} ORDER BY ns_page.${key}`;
}

/**
 * Read a SuiteQL query in chunks of up to SUITEQL_MAX_ROWS rows. Each chunk is
 * paged by offset; when NetSuite caps a chunk, the next one starts after the
 * last key read. Fails if the key is missing, not a whole number, or not
 * strictly increasing, because rows would then be skipped or repeated.
 */
export async function collectByKey(
	fetchPage: (query: string, limit: number, offset: number) => Promise<Page>,
	opts: {
		query: string;
		keyColumn: string;
		returnAll: boolean;
		limit: number;
		maxPages?: number;
		rowCap?: number;
		fail?: KeyFailure;
	},
): Promise<CollectResult> {
	const fail = opts.fail ?? failWithError;
	const key = String(opts.keyColumn).trim();
	const target = opts.returnAll ? Infinity : Math.max(1, Math.floor(Number(opts.limit)) || 1);
	const maxPages = opts.maxPages ?? MAX_PAGES;
	const items: IDataObject[] = [];
	let pages = 0;
	let after: string | undefined;
	let last: bigint | undefined;
	let grandTotal: number | undefined;
	for (;;) {
		const chunk = await collectPages(
			async (limit, offset) => await fetchPage(buildKeysetQuery(opts.query, key, after, fail), limit, offset),
			// The original limit keeps one page size for the whole run; the
			// total is trimmed below.
			{ returnAll: opts.returnAll, limit: opts.limit, maxPages: maxPages - pages, rowCap: opts.rowCap },
		);
		pages += chunk.pages;
		if (grandTotal === undefined && chunk.totalResults !== undefined) grandTotal = chunk.totalResults;
		for (const row of chunk.items) {
			const raw = row[key] ?? row[key.toLowerCase()];
			if (raw === undefined || raw === null || !KEY_VALUE_PATTERN.test(String(raw))) {
				return fail(
					`Page By Column "${key}" must be a whole-number column of the query's result; found ${raw === undefined || raw === null ? 'no value' : `"${String(raw)}"`}`,
				);
			}
			const value = BigInt(String(raw));
			if (last !== undefined && value <= last) {
				return fail(`Page By Column "${key}" must be unique: value ${String(raw)} is repeated or out of order`);
			}
			last = value;
			if (items.length < target) items.push(row);
		}
		if (items.length >= target) return { items, truncated: false, capped: false, totalResults: grandTotal, pages };
		if (chunk.truncated) return { items, truncated: true, capped: false, totalResults: grandTotal, pages };
		if (!chunk.capped || chunk.items.length === 0 || last === undefined) {
			return { items, truncated: false, capped: false, totalResults: grandTotal, pages };
		}
		after = last.toString();
	}
}
