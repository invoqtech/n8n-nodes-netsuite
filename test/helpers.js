// Minimal stand-ins for the n8n execution context. Only what the nodes call.
const { NodeOperationError } = require('n8n-workflow');

/**
 * params: either a flat object of parameter values, or a function
 * (name, itemIndex) => value. responder(options) returns the mocked response
 * of httpRequestWithAuthentication or throws.
 */
function makeExecuteContext({ typeVersion = 2, params = {}, items = [{ json: {} }], responder, continueOnFail = false }) {
	const calls = [];
	const hints = [];
	const warnings = [];
	const read = (name, i, fallback) => {
		const v = typeof params === 'function' ? params(name, i) : getPath(params, name);
		return v === undefined ? fallback : v;
	};
	const node = { name: 'NetSuite', typeVersion, type: 'netSuite', parameters: {} };
	const ctx = {
		calls,
		hints,
		warnings,
		getInputData: () => items,
		getNode: () => node,
		getNodeParameter: (name, i, fallback, opts) => {
			const v = read(name, i, fallback);
			if (opts && opts.extractValue && v && typeof v === 'object' && 'value' in v) return v.value;
			return v;
		},
		getCredentials: async () => ({ accountId: '1234567_SB1', consumerKey: 'ck' }),
		continueOnFail: () => continueOnFail,
		addExecutionHints: (...h) => hints.push(...h),
		logger: { error() {}, warn: (m) => warnings.push(m), debug() {}, info() {} },
		helpers: {
			httpRequestWithAuthentication: async (credType, options) => {
				calls.push(options);
				return responder(options, calls.length);
			},
			returnJsonArray: (data) => (Array.isArray(data) ? data : [data]).map((json) => ({ json })),
			constructExecutionMetaData: (data, { itemData }) => data.map((d) => ({ ...d, pairedItem: itemData })),
		},
	};
	return ctx;
}

function getPath(obj, path) {
	if (path in obj) return obj[path];
	return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function httpError(status, data, headers = {}) {
	const err = new Error(`Request failed with status code ${status}`);
	err.response = { status, data, headers };
	return err;
}

module.exports = { makeExecuteContext, httpError, NodeOperationError };
