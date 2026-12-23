// Offline tests of the certificate (JWT PS256) credential: token exchange and request signing.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { NetSuiteInvoqApi } = require('../dist/credentials/NetSuiteInvoqApi.credentials.js');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const creds = (over = {}) => ({
	accountId: '1234567_SB1',
	consumerKey: 'ck-123',
	certificateId: 'cert-abc',
	privateKey: PEM,
	...over,
});
const b64url = (s) => JSON.parse(Buffer.from(s, 'base64url').toString());

async function exchange(credentials, response = { access_token: 'tok-1', expires_in: 3600 }) {
	const calls = [];
	const helper = {
		helpers: {
			httpRequest: async (opts) => {
				calls.push(opts);
				if (response instanceof Error) throw response;
				return typeof response === 'function' ? response(opts) : response;
			},
		},
	};
	const out = await new NetSuiteInvoqApi().preAuthentication.call(helper, credentials);
	return { out, calls };
}

test('token exchange posts a valid PS256 client assertion to the account token URL', async () => {
	const { out, calls } = await exchange(creds());
	assert.deepEqual(out, { accessToken: 'tok-1' });
	assert.equal(calls.length, 1);
	const c = calls[0];
	const tokenUrl = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token';
	assert.equal(c.method, 'POST');
	assert.equal(c.url, tokenUrl);
	assert.equal(c.headers['Content-Type'], 'application/x-www-form-urlencoded');
	assert.equal(typeof c.body, 'string', 'form body must be pre-encoded so the JWT reaches NetSuite unchanged');

	const form = new URLSearchParams(c.body);
	assert.equal(form.get('grant_type'), 'client_credentials');
	assert.equal(form.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');

	const [h, p, sig] = form.get('client_assertion').split('.');
	assert.deepEqual(b64url(h), { alg: 'PS256', typ: 'JWT', kid: 'cert-abc' });
	const payload = b64url(p);
	assert.equal(payload.iss, 'ck-123');
	assert.equal(payload.aud, tokenUrl);
	assert.deepEqual(payload.scope, ['restlets', 'rest_webservices']);
	assert.ok(payload.exp - payload.iat <= 3600, 'NetSuite rejects assertions valid for more than 60 minutes');
	// Issued 30 s in the past (n8n clock ahead of NetSuite), valid for 5 minutes
	assert.ok(Math.abs(payload.iat - (Date.now() / 1000 - 30)) < 5);
	assert.ok(Math.abs(payload.exp - (Date.now() / 1000 + 300)) < 5);

	const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), {
		key: publicKey,
		padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
		saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
	}, Buffer.from(sig, 'base64url'));
	assert.ok(ok, 'signature must verify with the certificate public key');
});

for (const [name, mangle] of [
	['escaped \\n sequences', (k) => k.replace(/\n/g, '\\n')],
	['CRLF line endings', (k) => k.replace(/\n/g, '\r\n')],
	['one line with spaces', (k) => k.replace(/\n/g, ' ')],
	['raw base64 without BEGIN/END', (k) => k.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')],
]) {
	test(`private key pasted with ${name} still signs`, async () => {
		const { out } = await exchange(creds({ privateKey: mangle(PEM) }));
		assert.equal(out.accessToken, 'tok-1');
	});
}

test('a token response delivered as a JSON string is parsed', async () => {
	const { out } = await exchange(creds(), JSON.stringify({ access_token: 'tok-str' }));
	assert.equal(out.accessToken, 'tok-str');
});

for (const field of ['accountId', 'consumerKey', 'certificateId', 'privateKey']) {
	test(`empty ${field} fails before any HTTP call`, async () => {
		let called = false;
		const helper = { helpers: { httpRequest: async () => { called = true; } } };
		await assert.rejects(
			new NetSuiteInvoqApi().preAuthentication.call(helper, creds({ [field]: '  ' })),
			/is empty/,
		);
		assert.equal(called, false);
	});
}

test('an invalid private key fails with a signing error, not an HTTP call', async () => {
	await assert.rejects(exchange(creds({ privateKey: 'not-a-key' })), /JWT signing failed \(PS256\)/);
});

test('a token endpoint rejection surfaces the HTTP status and NetSuite body', async () => {
	const err = new Error('Request failed');
	err.response = { status: 400, data: { error: 'invalid_client' } };
	await assert.rejects(exchange(creds(), err), /Token exchange failed \(HTTP 400\).*invalid_client/);
});

test('a network failure during token exchange is reported as such', async () => {
	await assert.rejects(exchange(creds(), new Error('ECONNRESET')), /Token exchange network error.*ECONNRESET/);
});

test('a token response without access_token is rejected', async () => {
	await assert.rejects(exchange(creds(), { error: 'nope' }), /missing access_token/);
});

test('authenticate adds the bearer token and keeps existing headers', async () => {
	const out = await new NetSuiteInvoqApi().authenticate(
		{ ...creds(), accessToken: 'tok-9' },
		{ url: 'x', headers: { Prefer: 'transient' } },
	);
	assert.deepEqual(out.headers, { Prefer: 'transient', Authorization: 'Bearer tok-9' });
});

test('authenticate without a token fails clearly', async () => {
	await assert.rejects(new NetSuiteInvoqApi().authenticate(creds(), { url: 'x' }), /access token is missing/);
});

test('0.12 consumer key and certificate ID are trimmed before they go into the assertion', async () => {
	const { calls } = await exchange(creds({ consumerKey: '  ck-123 \n', certificateId: '\tcert-abc ' }));
	const [h, p] = new URLSearchParams(calls[0].body).get('client_assertion').split('.');
	assert.equal(b64url(h).kid, 'cert-abc');
	assert.equal(b64url(p).iss, 'ck-123');
});

test('0.10 the token request is never sent to a host made from a bad account ID', async () => {
	await assert.rejects(() => exchange(creds({ accountId: 'evil.example/x#' })), /Account ID is not valid/);
});

test('access token field is expirable so n8n re-runs preAuthentication on 401', () => {
	const f = new NetSuiteInvoqApi().properties.find((p) => p.name === 'accessToken');
	assert.equal(f.type, 'hidden');
	assert.equal(f.typeOptions.expirable, true);
});

test('credential test URL normalizes the account ID like the nodes do', () => {
	const { test: t } = new NetSuiteInvoqApi();
	// Evaluate the n8n expression body as plain JS for a sandbox account ID
	const expr = t.request.baseURL.replace(/^=/, '').replace(/\{\{(.*?)\}\}/g, (_, js) =>
		new Function('$credentials', `return ${js}`)({ accountId: '1234567_SB1' }),
	);
	assert.equal(expr, 'https://1234567-sb1.suitetalk.api.netsuite.com');
});
