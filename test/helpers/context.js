// Offline stand-ins for the n8n execution contexts the nodes run in.
// Every HTTP call is recorded; responses come from a queue (value, function or Error).
const { NodeApiError } = require('n8n-workflow');

const NODE = { id: 'n1', name: 'NetSuite', type: 'netSuite', typeVersion: 1, position: [0, 0], parameters: {} };

const getPath = (obj, path) =>
	path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);

function httpQueue(responses) {
	const calls = [];
	const queue = [...responses];
	const fn = async function (credentialName, opts) {
		calls.push({ credentialName, ...JSON.parse(JSON.stringify(opts)) });
		if (!queue.length) throw new Error(`Unexpected HTTP call #${calls.length}: ${opts.method} ${opts.url}`);
		const next = queue.shift();
		const out = typeof next === 'function' ? next(opts) : next;
		if (out instanceof Error) throw out;
		return out;
	};
	return { fn, calls, remaining: () => queue.length };
}

const base = (http, { accountId, continueOnFail, typeVersion = 2 }) => ({
	getNode: () => ({ ...NODE, typeVersion }),
	addExecutionHints() {},
	getCredentials: async () => ({ accountId }),
	continueOnFail: () => Boolean(continueOnFail),
	logger: { info() {}, warn() {}, error() {}, debug() {} },
	helpers: {
		httpRequestWithAuthentication: http.fn,
		returnJsonArray: (arr) => (Array.isArray(arr) ? arr : [arr]).map((json) => ({ json })),
		constructExecutionMetaData: (data, { itemData }) => data.map((d) => ({ ...d, pairedItem: itemData })),
	},
});

/** Context for NetSuite.execute(): params is one object, or an array with one object per item */
function executeContext({ params, responses = [], accountId = '1234567_SB1', continueOnFail = false, items, typeVersion }) {
	const http = httpQueue(responses);
	const perItem = Array.isArray(params) ? params : null;
	const inputItems = items || (perItem ? perItem.map(() => ({ json: {} })) : [{ json: {} }]);
	const ctx = {
		...base(http, { accountId, continueOnFail, typeVersion }),
		getInputData: () => inputItems,
		getNodeParameter(name, i, fallback) {
			const p = perItem ? perItem[i] : params;
			const v = getPath(p, name);
			if (v === undefined) {
				if (arguments.length >= 3) return fallback;
				throw new Error(`Missing parameter ${name}`);
			}
			return v;
		},
	};
	return { ctx, calls: http.calls, remaining: http.remaining };
}

/** Context for NetSuiteTrigger.poll() */
function pollContext({ params, responses = [], staticData = {}, mode = 'trigger', accountId = '1234567_SB1', typeVersion = 1 }) {
	const http = httpQueue(responses);
	const ctx = {
		...base(http, { accountId, typeVersion }),
		getMode: () => mode,
		getWorkflowStaticData: () => staticData,
		getNodeParameter(name, fallback) {
			const v = getPath(params, name);
			if (v === undefined) {
				if (arguments.length >= 2) return fallback;
				throw new Error(`Missing parameter ${name}`);
			}
			return v;
		},
	};
	return { ctx, calls: http.calls, staticData, remaining: http.remaining };
}

/**
 * The error n8n hands a node when httpRequestWithAuthentication gets a non-2xx:
 * an AxiosError wrapped in NodeApiError, exactly as n8n-core does it.
 */
function netsuiteHttpError(status, body, headers = {}) {
	class AxiosError extends Error {}
	const axiosErr = new AxiosError(`Request failed with status code ${status}`);
	axiosErr.isAxiosError = true;
	axiosErr.response = { status, data: body, headers };
	return new NodeApiError(NODE, axiosErr);
}

/** NetSuite REST error body shape */
const nsErrorBody = (status, title, code, detail) => ({
	type: 'https://www.rfc-editor.org/rfc/rfc9110.html',
	title,
	status,
	'o:errorDetails': [{ detail, 'o:errorCode': code }],
});

module.exports = { executeContext, pollContext, netsuiteHttpError, nsErrorBody, NODE };
