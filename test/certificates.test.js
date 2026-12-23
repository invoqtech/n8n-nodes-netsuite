const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const c = require('../dist/nodes/NetSuite/certificates.js');
const { httpError } = require('./helpers');

const ACCOUNT = '1234567_SB1';
const CERTS = 'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/clients/ck/certificates';

// One real 4096-bit generation, as shipped
const now = new Date('2026-12-04T10:00:00Z');
const generated = c.generateKeyPairAndCertificate({ commonName: 'n8n NetSuite test', days: 365, now });

test('generated certificate parses, is self-signed, and matches its key', () => {
	const x = new crypto.X509Certificate(generated.certificatePem);
	assert.equal(x.subject, 'CN=n8n NetSuite test');
	assert.equal(x.issuer, 'CN=n8n NetSuite test');
	assert.equal(new Date(x.validFrom).getTime(), now.getTime() - 5 * 60 * 1000);
	assert.equal(new Date(x.validTo).getTime(), now.getTime() - 5 * 60 * 1000 + 365 * 86400000);
	assert.equal(x.verify(x.publicKey), true, 'signature verifies with its own public key');
	const key = crypto.createPrivateKey(generated.privateKeyPem);
	assert.equal(x.checkPrivateKey(key), true);
	assert.equal(key.asymmetricKeyDetails.modulusLength, 4096);
	assert.equal(x.ca, true);
	assert.match(x.serialNumber, /^[0-9A-F]+$/);
	assert.equal(generated.fingerprint, c.publicKeyFingerprint(generated.privateKeyPem));
	assert.equal(generated.fingerprint, c.publicKeyFingerprint(x.publicKey));
});

test('validity is capped at the NetSuite maximum and handles post-2049 dates', () => {
	const g = c.generateKeyPairAndCertificate({ commonName: 'cap', days: 5000, modulusLength: 2048, now: new Date('2049-06-01T00:00:00Z') });
	const x = new crypto.X509Certificate(g.certificatePem);
	const days = (new Date(x.validTo) - new Date(x.validFrom)) / 86400000;
	assert.equal(days, c.MAX_CERTIFICATE_DAYS);
	assert.ok(new Date(x.validTo).getUTCFullYear() >= 2050, 'GeneralizedTime after 2049 parses');
	assert.equal(x.verify(x.publicKey), true);
});

test('list parsing is tolerant of shapes', () => {
	assert.deepEqual(c.parseCertificateList([{ id: 'a' }]), [{ id: 'a' }]);
	assert.deepEqual(c.parseCertificateList({ items: [{ id: 'a' }] }), [{ id: 'a' }]);
	assert.deepEqual(c.parseCertificateList({ statusCode: 200, headers: {}, body: '{"certificates":[{"kid":"k"}]}' }), [{ kid: 'k' }]);
	assert.deepEqual(c.parseCertificateList(''), []);
	const list = [
		{ certificateId: 'old', validUntil: '2027-01-01T00:00:00Z' },
		{ kid: 'other', endDate: '2028-01-01' },
	];
	assert.equal(c.findCertificateExpiry(list, 'old').toISOString(), '2027-01-01T00:00:00.000Z');
	assert.equal(c.findCertificateExpiry(list, 'other').getUTCFullYear(), 2028);
	assert.equal(c.findCertificateExpiry(list, 'missing'), undefined);
	assert.equal(c.findCertificateExpiry([{ id: 'x' }], 'x'), undefined);
});

test('upload finds the id in body or Location, and fails precisely otherwise', async () => {
	let seen;
	const respond = (r) => async (o) => ((seen = o), r);
	const up = (r) => c.uploadCertificate(respond(r), ACCOUNT, 'ck', { certificatePem: 'PEM', roleId: '3', entityId: '-5' });
	assert.equal(await up({ statusCode: 200, headers: {}, body: { certificateId: 'N1' } }), 'N1');
	assert.deepEqual(seen.body, { fileContent: 'PEM', role: 3, entity: -5 });
	assert.equal(seen.url, CERTS);
	assert.equal(seen.method, 'POST');
	assert.equal(seen.returnFullResponse, true);
	assert.equal(await up({ statusCode: 200, headers: {}, body: '{"id":"N2"}' }), 'N2');
	assert.equal(await up({ statusCode: 200, headers: {}, body: { kid: 'N3' } }), 'N3');
	assert.equal(await up({ statusCode: 204, headers: { Location: `${CERTS}/N4` }, body: '' }), 'N4');
	await assert.rejects(() => up({ statusCode: 200, headers: {}, body: { ok: true } }), /returned no certificate ID: looked for certificate_id, certificateId, id in the body and for a Location header/);
});

test('revoke posts to /{id}/revoke', async () => {
	let seen;
	await c.revokeCertificate(async (o) => (seen = o), ACCOUNT, 'ck', 'old 1');
	assert.equal(seen.method, 'POST');
	assert.equal(seen.url, `${CERTS}/old%201/revoke`);
});

// ---------------------------------------------------------------------------
// Rotation state machine
// ---------------------------------------------------------------------------

const oldKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const NOW = Date.parse('2026-12-04T10:00:00Z');
const DAY = 86400000;
const baseCreds = (extra = {}) => ({
	accountId: ACCOUNT,
	consumerKey: 'ck',
	certificateId: 'old',
	privateKey: oldKey,
	rotationEnabled: true,
	rotateBeforeDays: 30,
	roleId: '3',
	entityId: '-5',
	certificateExpiresAt: new Date(NOW + 10 * DAY).toISOString(),
	previousCertificateId: '',
	rotatedKeyFingerprint: '',
	...extra,
});

/** Mocked NetSuite: records calls; behaviour switches per test */
function mockDeps({ upload, mintNewFails = false, revoke, list } = {}) {
	const log = [];
	const fake = c.generateKeyPairAndCertificate({ commonName: 'fake', days: 720, modulusLength: 2048, now: new Date(NOW) });
	const deps = {
		now: () => NOW,
		generate: () => fake,
		mintToken: async ({ certificateId, privateKey }) => {
			log.push(`mint:${certificateId}`);
			if (certificateId !== 'old' && mintNewFails) throw new Error('invalid_grant');
			assert.ok(privateKey.includes('PRIVATE KEY'));
			return `token-${certificateId}`;
		},
		request: async (o, token) => {
			const what = o.url.endsWith('/revoke') ? `revoke:${o.url.split('/').slice(-2)[0]}` : `${o.method}:certificates`;
			log.push(`${what}@${token}`);
			if (what.startsWith('revoke')) return revoke ? revoke() : {};
			if (o.method === 'GET') return list ? list() : [];
			return upload ? upload(o) : { statusCode: 200, headers: {}, body: { certificateId: 'new' } };
		},
	};
	return { deps, log, fake };
}

test('rotation disabled: plain token, nothing else', async () => {
	const { deps, log } = mockDeps();
	const out = await c.preAuthenticateWithRotation(baseCreds({ rotationEnabled: false }), deps);
	assert.deepEqual(out, { accessToken: 'token-old' });
	assert.deepEqual(log, ['mint:old']);
});

test('expiry far away: no rotation', async () => {
	const { deps, log } = mockDeps();
	const out = await c.preAuthenticateWithRotation(baseCreds({ certificateExpiresAt: new Date(NOW + 90 * DAY).toISOString() }), deps);
	assert.deepEqual(out, { accessToken: 'token-old' });
	assert.deepEqual(log, ['mint:old']);
});

test('unknown expiry: learned from the list and stored, without rotating', async () => {
	const { deps, log } = mockDeps({ list: () => ({ items: [{ id: 'old', validUntil: '2027-01-01T00:00:00Z' }] }) });
	const out = await c.preAuthenticateWithRotation(baseCreds({ certificateExpiresAt: '' }), deps);
	assert.equal(out.accessToken, 'token-old');
	assert.equal(out.certificateExpiresAt, '2027-01-01T00:00:00.000Z');
	assert.equal(out.privateKey, undefined);
	assert.deepEqual(log, ['mint:old', 'GET:certificates@token-old']);
});

test('phase A happy path: upload, prove the new key, switch; nothing revoked yet', async () => {
	const { deps, log, fake } = mockDeps();
	const out = await c.preAuthenticateWithRotation(baseCreds(), deps);
	assert.deepEqual(log, ['mint:old', 'POST:certificates@token-old', 'mint:new']);
	assert.equal(out.accessToken, 'token-new');
	assert.equal(out.privateKey, fake.privateKeyPem);
	assert.equal(out.certificateId, 'new');
	assert.equal(out.previousCertificateId, 'old');
	assert.equal(out.certificateExpiresAt, fake.notAfter.toISOString());
	assert.equal(out.rotatedKeyFingerprint, fake.fingerprint);
	assert.match(out.rotationStatus, /Switched to new certificate new/);
});

test('phase A upload failure: old token, credential untouched', async () => {
	const { deps, log } = mockDeps({ upload: () => { throw httpError(403, { title: 'Forbidden' }); } });
	const out = await c.preAuthenticateWithRotation(baseCreds(), deps);
	assert.equal(out.accessToken, 'token-old');
	assert.equal(out.privateKey, undefined);
	assert.equal(out.certificateId, undefined);
	assert.equal(out.previousCertificateId, undefined);
	assert.match(out.rotationStatus, /upload failed/);
	assert.deepEqual(log, ['mint:old', 'POST:certificates@token-old']);
});

test('phase A upload without an id: old token, precise status', async () => {
	const { deps } = mockDeps({ upload: () => ({ statusCode: 200, headers: {}, body: {} }) });
	const out = await c.preAuthenticateWithRotation(baseCreds(), deps);
	assert.equal(out.accessToken, 'token-old');
	assert.match(out.rotationStatus, /no certificate ID/);
});

test('phase A new-key token failure: old token kept, unused upload revoked', async () => {
	const { deps, log } = mockDeps({ mintNewFails: true });
	const out = await c.preAuthenticateWithRotation(baseCreds(), deps);
	assert.equal(out.accessToken, 'token-old');
	assert.equal(out.privateKey, undefined);
	assert.equal(out.certificateId, undefined);
	assert.deepEqual(log, ['mint:old', 'POST:certificates@token-old', 'mint:new', 'revoke:new@token-old']);
	assert.match(out.rotationStatus, /could not obtain a token, kept the old one/);
});

test('phase A missing role/entity: no upload', async () => {
	const { deps, log } = mockDeps();
	const out = await c.preAuthenticateWithRotation(baseCreds({ roleId: '' }), deps);
	assert.equal(out.accessToken, 'token-old');
	assert.deepEqual(log, ['mint:old']);
});

const phaseB = (fake, extra = {}) =>
	baseCreds({
		certificateId: 'new',
		privateKey: fake.privateKeyPem,
		certificateExpiresAt: fake.notAfter.toISOString(),
		previousCertificateId: 'old',
		rotatedKeyFingerprint: fake.fingerprint,
		...extra,
	});

test('phase B: running from storage with the new key revokes the old certificate', async () => {
	const { deps, log, fake } = mockDeps();
	const out = await c.preAuthenticateWithRotation(phaseB(fake), deps);
	assert.deepEqual(log, ['mint:new', 'revoke:old@token-new']);
	assert.equal(out.accessToken, 'token-new');
	assert.equal(out.previousCertificateId, '');
	assert.equal(out.rotatedKeyFingerprint, '');
	assert.match(out.rotationStatus, /Rotation complete/);
});

test('phase B revoke failure: request still succeeds, revoke retried next time', async () => {
	const { deps, fake } = mockDeps({ revoke: () => { throw httpError(500, {}); } });
	const out = await c.preAuthenticateWithRotation(phaseB(fake), deps);
	assert.equal(out.accessToken, 'token-new');
	assert.equal(out.previousCertificateId, undefined, 'field kept as stored');
	assert.match(out.rotationStatus, /failed, will retry/);
});

test('phase B revoke 404 (already revoked) counts as done', async () => {
	const { deps, fake } = mockDeps({ revoke: () => { throw httpError(404, {}); } });
	const out = await c.preAuthenticateWithRotation(phaseB(fake), deps);
	assert.equal(out.previousCertificateId, '');
});

test('phase B with a stored key that is not the rotated one never revokes', async () => {
	// e.g. the private key comes from an expression: n8n did not overwrite it
	const { deps, log, fake } = mockDeps();
	const out = await c.preAuthenticateWithRotation(phaseB(fake, { privateKey: oldKey, certificateId: 'old' }), deps);
	assert.deepEqual(log, ['mint:old'], 'no revoke call');
	assert.equal(out.accessToken, 'token-old');
	assert.equal(out.previousCertificateId, '');
	assert.equal(out.certificateExpiresAt, '', 'expiry is re-learned for the certificate really in use');
	assert.match(out.rotationStatus, /Did not revoke/);
	assert.equal(out.rotationEnabled, false, 'no hourly re-rotation loop');
});

test('new certificate ID saved but key not saved: rolls back to the old certificate and switches rotation off', async () => {
	const { deps, log, fake } = mockDeps({ mintNewFails: true });
	const out = await c.preAuthenticateWithRotation(phaseB(fake, { privateKey: oldKey }), deps);
	assert.deepEqual(log, ['mint:new', 'mint:old'], 'nothing uploaded or revoked');
	assert.equal(out.accessToken, 'token-old');
	assert.equal(out.certificateId, 'old');
	assert.equal(out.previousCertificateId, '');
	assert.equal(out.rotationEnabled, false);
	assert.match(out.rotationStatus, /rolled back/);
});

test('a failing token with the current key fails as before (no rotation attempted)', async () => {
	const deps = { ...mockDeps().deps, mintToken: async () => { throw new Error('Token exchange failed (HTTP 401)'); } };
	await assert.rejects(() => c.preAuthenticateWithRotation(baseCreds(), deps), /HTTP 401/);
});

// ---------------------------------------------------------------------------
// Wiring: credential and node resource
// ---------------------------------------------------------------------------

const { NetSuiteInvoqApi } = require('../dist/credentials/NetSuiteInvoqApi.credentials.js');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { makeExecuteContext } = require('./helpers');

test('credential with rotation on learns expiry using the bearer token it just minted', async () => {
	const seen = [];
	const httpRequest = async (o) => {
		seen.push(o);
		if (o.url.endsWith('/token')) return { access_token: 'tok' };
		return { items: [{ id: 'old', validUntil: '2030-01-01T00:00:00Z' }] };
	};
	const out = await new NetSuiteInvoqApi().preAuthentication.call(
		{ helpers: { httpRequest } },
		{ ...baseCreds({ certificateExpiresAt: '' }), privateKey: oldKey.replace(/\n/g, '\\n') },
	);
	assert.equal(out.accessToken, 'tok');
	assert.equal(out.certificateExpiresAt, '2030-01-01T00:00:00.000Z');
	assert.equal(seen[1].url, CERTS);
	assert.equal(seen[1].headers.Authorization, 'Bearer tok');
});

test('Certificate resource lists, and refuses to revoke the certificate in use', async () => {
	const list = makeExecuteContext({
		params: { resource: 'certificate', operation: 'getAll' },
		responder: () => ({ items: [{ id: 'a' }, { id: 'b' }] }),
	});
	list.getCredentials = async () => ({ accountId: ACCOUNT, consumerKey: 'ck', certificateId: 'a' });
	const [out] = await new NetSuite().execute.call(list);
	assert.equal(list.calls[0].url, CERTS);
	assert.deepEqual(out.map((o) => o.json.id), ['a', 'b']);

	const revoke = makeExecuteContext({
		params: { resource: 'certificate', operation: 'revoke', certificateId: 'a' },
		responder: () => ({}),
	});
	revoke.getCredentials = list.getCredentials;
	await assert.rejects(() => new NetSuite().execute.call(revoke), /lock this credential out/);
	assert.equal(revoke.calls.length, 0);

	const ok = makeExecuteContext({
		params: { resource: 'certificate', operation: 'revoke', certificateId: 'b' },
		responder: () => ({}),
	});
	ok.getCredentials = list.getCredentials;
	const [res] = await new NetSuite().execute.call(ok);
	assert.equal(ok.calls[0].url, `${CERTS}/b/revoke`);
	assert.deepEqual(res[0].json, { success: true, certificateId: 'b' });
});

test("NetSuite's own field names: certificate_id and valid_until", () => {
	const list = [
		{ certificate_id: 'abc', valid_until: '2027-01-01T00:00:00Z', revoked: false, role: 3, entity: 5 },
		{ certificate_id: 'def', valid_until: '2028-06-01T00:00:00Z', revoked: false },
	];
	assert.equal(c.certificateIdOf(list[0]), 'abc');
	assert.equal(c.findCertificateExpiry(list, 'def').getUTCFullYear(), 2028);
	assert.equal(c.findCertificateExpiry(list, 'abc').toISOString(), '2027-01-01T00:00:00.000Z');
});
