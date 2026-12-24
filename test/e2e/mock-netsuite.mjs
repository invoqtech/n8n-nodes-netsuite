// A stand-in for NetSuite for the end-to-end test. No dependencies.
//
// It is an HTTP proxy (CONNECT) that answers every HTTPS request itself, with
// a certificate for *.suitetalk.api.netsuite.com from a test authority. n8n
// is started with HTTPS_PROXY set to this server and NODE_EXTRA_CA_CERTS set
// to the test authority, so the node and the credential run unchanged and
// believe they talk to NetSuite.
//
// Usage: node mock-netsuite.mjs <port> <cert.pem> <key.pem> <requests.log>
import fs from 'node:fs';
import http from 'node:http';
import tls from 'node:tls';

const [port, certFile, keyFile, logFile] = process.argv.slice(2);
const TOKEN = 'e2e-access-token';
const secure = tls.createSecureContext({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) });

const send = (res, status, body, headers = {}) => {
	const text = body === undefined ? '' : JSON.stringify(body);
	res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
	res.end(text);
};
const nsError = (status, code, detail, path) => ({
	type: 'https://www.rfc-editor.org/rfc/rfc9110.html',
	title: 'Error',
	status,
	'o:errorDetails': [{ detail, 'o:errorCode': code, ...(path ? { 'o:errorPath': path } : {}) }],
});

function tokenRequest(body) {
	const form = new URLSearchParams(body);
	const assertion = String(form.get('client_assertion') ?? '').split('.');
	if (form.get('grant_type') !== 'client_credentials' || assertion.length !== 3) return 'bad form';
	const header = JSON.parse(Buffer.from(assertion[0], 'base64url').toString());
	const payload = JSON.parse(Buffer.from(assertion[1], 'base64url').toString());
	if (header.alg !== 'PS256' || !header.kid) return 'bad JWT header';
	if (payload.iss !== 'e2e-consumer-key') return 'consumer key not trimmed';
	const now = Date.now() / 1000;
	if (!(payload.iat <= now) || !(payload.exp > now) || payload.exp - payload.iat > 3600) return 'bad JWT times';
	return '';
}

const inner = http.createServer((req, res) => {
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const body = Buffer.concat(chunks).toString();
		const url = new URL(req.url, `https://${req.headers.host}`);
		const authed = req.headers.authorization === `Bearer ${TOKEN}`;
		fs.appendFileSync(
			logFile,
			`${JSON.stringify({ method: req.method, host: req.headers.host, path: url.pathname, query: url.search, authed, body: body.slice(0, 2000) })}\n`,
		);
		const p = url.pathname;
		if (req.method === 'POST' && p === '/services/rest/auth/oauth2/v1/token') {
			const problem = tokenRequest(body);
			if (problem) return send(res, 400, { error: 'invalid_request', error_description: problem });
			return send(res, 200, { access_token: TOKEN, expires_in: '3600', token_type: 'Bearer' });
		}
		if (!authed) return send(res, 401, nsError(401, 'INVALID_LOGIN', 'Invalid login attempt.'));
		if (req.method === 'GET' && p === '/services/rest/record/v1/customer/1') {
			return send(res, 200, { id: '1', companyName: 'E2E Customer', links: [] });
		}
		if (req.method === 'POST' && p === '/services/rest/query/v1/suiteql') {
			const offset = Number(url.searchParams.get('offset') ?? 0);
			const q = JSON.parse(body || '{}').q;
			return send(res, 200, {
				items: [{ id: String(offset + 1), q, links: [] }, { id: String(offset + 2), q, links: [] }],
				hasMore: false,
				totalResults: 2,
			});
		}
		if (req.method === 'POST' && p === '/services/rest/record/v1/customer') {
			res.writeHead(204, { Location: `https://${req.headers.host}/services/rest/record/v1/customer/4711` });
			return res.end();
		}
		if (req.method === 'PATCH' && p === '/services/rest/record/v1/salesOrder/7') {
			return send(res, 400, nsError(400, 'INVALID_CONTENT', 'Invalid value for the field.', 'item.items[0].quantity'));
		}
		return send(res, 404, nsError(404, 'NONEXISTENT_ID', 'The record does not exist.'));
	});
});

const proxy = http.createServer((req, res) => send(res, 400, { error: 'CONNECT only' }));
proxy.on('connect', (req, socket) => {
	// Only NetSuite hosts are answered: any other host shows a request that must not leave the test
	if (!/\.(suitetalk|restlets)\.api\.netsuite\.com:443$/.test(req.url)) {
		fs.appendFileSync(logFile, `${JSON.stringify({ refused: req.url })}\n`);
		socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
		return;
	}
	socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
	const secured = new tls.TLSSocket(socket, { isServer: true, secureContext: secure });
	secured.on('error', () => socket.destroy());
	inner.emit('connection', secured);
});
proxy.listen(Number(port), '127.0.0.1', () => console.log(`mock NetSuite on 127.0.0.1:${port}`));
