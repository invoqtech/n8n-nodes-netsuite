import type {
	IDataObject,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodeProperties,
	INodePropertyOptions,
} from 'n8n-workflow';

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

export function buildSuiteTalkBaseUrl(accountId: string): string {
	return `https://${normalizeAccountId(accountId)}.suitetalk.api.netsuite.com/services/rest`;
}

export function buildRestletBaseUrl(accountId: string): string {
	return `https://${normalizeAccountId(accountId)}.restlets.api.netsuite.com/app/site/hosting/restlet.nl`;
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
}): string {
	const wmField = opts.event === 'created' ? opts.dateCreatedField : opts.dateModifiedField;
	const since = `TO_DATE('${opts.watermark}', '${NS_TS_FORMAT}')`;
	const selected = opts.fields.trim() === '*' || !opts.fields.trim() ? 't.*' : opts.fields;
	let where = `t.${wmField} >= ${since}`;
	if (opts.typeCode) {
		where += ` AND ${typeCodeFilter(opts.typeCode, 't.')}`;
	}
	if (opts.event === 'updated') {
		if ((opts.typeVersion ?? 1) >= 2) {
			// Modified after it was created, however old the creation is. The v1
			// form (created before the watermark) dropped records created after
			// the watermark and edited before the next poll.
			where += ` AND t.${opts.dateModifiedField} > t.${opts.dateCreatedField}`;
		} else {
			where += ` AND t.${opts.dateCreatedField} < ${since}`;
		}
	}
	if (opts.additionalFilters.trim()) {
		where += ` ${opts.additionalFilters.trim()}`;
	}
	return (
		`SELECT ${selected}, t.id AS ${WM_ID_COLUMN}, TO_CHAR(t.${wmField}, '${NS_TS_FORMAT}') AS ${WM_COLUMN} ` +
		`FROM ${opts.recordType} t WHERE ${where} ORDER BY t.${wmField}, t.id`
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

	return { items, next: { watermark, boundaryIds: [...boundary] } };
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
// Error parsing
// ---------------------------------------------------------------------------

export function parseNetSuiteError(error: unknown): string {
	let errorMessage = (error as Error).message;

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const err = error as any;
	if (err.description) {
		try {
			const errBody = JSON.parse(err.description as string) as IDataObject;
			if (errBody['o:errorDetails']) {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const details = errBody['o:errorDetails'] as any[];
				if (Array.isArray(details) && details.length > 0) {
					errorMessage = details
						.map(
							// eslint-disable-next-line @typescript-eslint/no-explicit-any
							(d: any) =>
								`${(d['o:errorCode'] as string) || 'ERROR'}: ${(d.detail as string) || (d.message as string) || ''}`,
						)
						.join('; ');
				}
			} else if (errBody.title) {
				errorMessage = `${errBody.title as string}: ${(errBody.detail as string) || (errBody['o:errorCode'] as string) || ''}`;
			}
		} catch {
			// Response is not JSON, keep original error message
		}
	}

	// Add contextual help for common error codes
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const statusCode = (error as any).statusCode || (error as any).httpCode;
	if (statusCode === 400) {
		errorMessage += ' — Check that field names and values match NetSuite\'s expected format for this record type.';
	} else if (statusCode === 401) {
		errorMessage += ' — Authentication failed. Verify your M2M credentials and certificate mapping. For setup help, visit invoqtech.com';
	} else if (statusCode === 403) {
		errorMessage += ' — This typically requires role/permission configuration in NetSuite. For help, visit invoqtech.com';
	} else if (statusCode === 404) {
		errorMessage += ' — Record or resource not found. Verify the record type and ID exist in your NetSuite account.';
	}

	return errorMessage;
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

async function fetchCatalog(context: ILoadOptionsFunctions, accountId: string): Promise<string[]> {
	const response = (await context.helpers.httpRequestWithAuthentication.call(
		context,
		'netSuiteInvoqApi',
		{
			method: 'GET',
			url: `${buildSuiteTalkBaseUrl(accountId)}/record/v1/metadata-catalog`,
			headers: { Prefer: 'transient' },
		} as IHttpRequestOptions,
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
		pending = fetchCatalog(context, accountId)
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
}

/**
 * Fetch pages until `limit` rows are collected (or all rows with returnAll),
 * the API reports no more data, or `maxPages` is reached. `truncated` is true
 * only when the page cap stopped the loop while more data existed.
 */
export async function collectPages(
	fetchPage: (limit: number, offset: number) => Promise<Page>,
	opts: { returnAll: boolean; limit: number; maxPages?: number },
): Promise<{ items: IDataObject[]; truncated: boolean; pages: number }> {
	const pageSize = pageSizeFor(opts.returnAll, opts.limit);
	const target = opts.returnAll ? Infinity : Math.max(1, Math.floor(Number(opts.limit)) || 1);
	const maxPages = opts.maxPages ?? MAX_PAGES;
	const items: IDataObject[] = [];
	let offset = 0;
	let pages = 0;
	for (;;) {
		if (pages >= maxPages) return { items, truncated: true, pages };
		pages++;
		const page = await fetchPage(pageSize, offset);
		items.push(...page.items);
		if (items.length >= target) {
			items.length = target;
			return { items, truncated: false, pages };
		}
		if (!page.hasMore || page.items.length === 0) return { items, truncated: false, pages };
		offset += page.items.length;
	}
}
