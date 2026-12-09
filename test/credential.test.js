const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { NetSuiteInvoqApi, describePrivateKey } = require('../dist/credentials/NetSuiteInvoqApi.credentials.js');

const base = { accountId: ' 1234567_SB1 ', consumerKey: 'ck', certificateId: 'kid1' };

test('JWT signing error never echoes key material', async () => {
	const secret = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDSECRETSECRET';
	const cred = new NetSuiteInvoqApi();
	await assert.rejects(
		() =>
			cred.preAuthentication.call(
				{ helpers: { httpRequest: async () => ({}) } },
				{ ...base, privateKey: `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----` },
			),
		(err) => {
			assert.match(err.message, /JWT signing failed/);
			assert.match(err.message, /PEM header found, key type "PRIVATE KEY"/);
			assert.ok(!err.message.includes('MIIE'), 'no key bytes in the message');
			assert.ok(!err.message.includes('SECRET'));
			return true;
		},
	);
	assert.equal(describePrivateKey('abc'), 'No PEM header was found in the key.');
});

test('token URL uses the trimmed account ID; JWT is PS256 with the kid', async () => {
	const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
	const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
	let seen;
	const cred = new NetSuiteInvoqApi();
	const out = await cred.preAuthentication.call(
		{ helpers: { httpRequest: async (o) => ((seen = o), { access_token: 'tok' }) } },
		{ ...base, privateKey: pem },
	);
	assert.equal(out.accessToken, 'tok');
	assert.equal(seen.url, 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token');
	const jwt = new URLSearchParams(seen.body).get('client_assertion');
	const header = JSON.parse(Buffer.from(jwt.split('.')[0], 'base64url').toString());
	assert.deepEqual(header, { alg: 'PS256', typ: 'JWT', kid: 'kid1' });
});

test('credential test URL trims the account ID', () => {
	const cred = new NetSuiteInvoqApi();
	assert.match(cred.test.request.baseURL, /accountId\.trim\(\)\.toLowerCase\(\)/);
});
