import * as crypto from 'crypto';
import type {
	IAuthenticate,
	Icon,
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	IDataObject,
	IHttpRequestHelper,
	IHttpRequestOptions,
	INodeProperties,
} from 'n8n-workflow';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function base64urlEncode(str: string): string {
	return Buffer.from(str)
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
}

function base64urlEncodeBuffer(buf: Buffer): string {
	return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

import { accountHostLabel } from '../nodes/NetSuite/utils';
import { preAuthenticateWithRotation } from '../nodes/NetSuite/certificates';


/**
 * Normalize PEM private key into a format that Node's crypto module accepts.
 *
 * Handles every variant we've seen from n8n's form storage:
 *  - Literal \\n / \\r\\n sequences instead of real newlines
 *  - Entire key on one line (spaces instead of newlines)
 *  - Raw base64 without BEGIN/END headers
 *  - Correct PEM (passed through)
 *
 * Strategy: always extract the raw base64, then rebuild the PEM from scratch.
 */
function normalizePem(raw: string): string {
	// Step 1 — resolve escaped newlines to real ones
	let key = raw
		.replace(/\\r\\n/g, '\n')
		.replace(/\\n/g, '\n')
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.trim();

	// Step 2 — detect PEM type header (PRIVATE KEY, RSA PRIVATE KEY, EC PRIVATE KEY, etc.)
	const headerMatch = key.match(/-----BEGIN ([A-Z ]+)-----/);
	const pemType = headerMatch ? headerMatch[1] : 'PRIVATE KEY';

	// Step 3 — strip PEM headers/footers to get the raw base64
	key = key
		.replace(/-----BEGIN [A-Z ]+-----/g, '')
		.replace(/-----END [A-Z ]+-----/g, '');

	// Step 4 — remove all whitespace from the base64 content
	const base64Content = key.replace(/\s+/g, '');

	// Step 5 — rebuild with proper 64-char lines
	const lines: string[] = [];
	for (let i = 0; i < base64Content.length; i += 64) {
		lines.push(base64Content.substring(i, i + 64));
	}

	return `-----BEGIN ${pemType}-----\n${lines.join('\n')}\n-----END ${pemType}-----`;
}

/**
 * Describe a private key for error messages without echoing any key material:
 * only whether a PEM header was present and which key type it declares.
 */
export function describePrivateKey(raw: string): string {
	const header = /-----BEGIN ([A-Z ]+)-----/.exec(String(raw ?? ''));
	if (!header) return 'No PEM header was found in the key.';
	return `PEM header found, key type "${header[1]}".`;
}

/**
 * Performs the full JWT signing + token exchange through n8n's own HTTP helper.
 * The form body is sent as a pre-encoded string so the signed client_assertion
 * reaches NetSuite byte for byte. Returns the raw access_token string.
 */
export const JWT_CLOCK_SKEW_SECONDS = 30;
export const JWT_LIFETIME_SECONDS = 300;

async function exchangeForAccessToken(
	helper: IHttpRequestHelper,
	credentials: ICredentialDataDecryptedObject,
): Promise<string> {
	// --- Validate inputs ---
	// Trimmed once: a pasted space or line break in the key or ID gives a 401 with no useful message
	const rawAccountId = credentials.accountId as string;
	const consumerKey = String(credentials.consumerKey ?? '').trim();
	const certificateId = String(credentials.certificateId ?? '').trim();
	const rawPrivateKey = credentials.privateKey as string;

	if (!rawAccountId || !rawAccountId.trim()) {
		throw new Error('NetSuite credential error: Account ID is empty.');
	}
	if (!consumerKey) {
		throw new Error('NetSuite credential error: Consumer Key is empty.');
	}
	if (!certificateId) {
		throw new Error('NetSuite credential error: Certificate ID is empty.');
	}
	if (!rawPrivateKey || !rawPrivateKey.trim()) {
		throw new Error('NetSuite credential error: Certificate Private Key is empty.');
	}

	const accountId = accountHostLabel(rawAccountId);
	const privateKey = normalizePem(rawPrivateKey);
	const tokenUrl = `https://${accountId}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token`;
	const now = Math.floor(Date.now() / 1000);

	// --- Build JWT ---
	const header = { alg: 'PS256', typ: 'JWT', kid: certificateId };
	const payload = {
		iss: consumerKey,
		scope: ['restlets', 'rest_webservices'],
		// The n8n clock can be ahead of NetSuite's: an "issued at" in the future is refused.
		// The assertion is used once, at once, so it does not need NetSuite's 60-minute maximum.
		iat: now - JWT_CLOCK_SKEW_SECONDS,
		exp: now + JWT_LIFETIME_SECONDS,
		aud: tokenUrl,
	};

	const encodedHeader = base64urlEncode(JSON.stringify(header));
	const encodedPayload = base64urlEncode(JSON.stringify(payload));
	const signingInput = `${encodedHeader}.${encodedPayload}`;

	// --- Sign JWT ---
	let jwt: string;
	try {
		const signature = crypto.sign('sha256', Buffer.from(signingInput), {
			key: privateKey,
			padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
			saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
		});
		jwt = `${signingInput}.${base64urlEncodeBuffer(signature)}`;
	} catch (signError) {
		throw new Error(
			`JWT signing failed (PS256). ${describePrivateKey(rawPrivateKey)} ` +
				`Check that Certificate Private Key holds the full RSA private key in PEM format. ` +
				`Detail: ${(signError as Error).message}`,
		);
	}

	// --- Exchange JWT for access token ---
	const tokenBody = new URLSearchParams({
		grant_type: 'client_credentials',
		client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
		client_assertion: jwt,
	}).toString();

	let tokenResponse: unknown;
	try {
		tokenResponse = await helper.helpers.httpRequest({
			method: 'POST',
			url: tokenUrl,
			body: tokenBody,
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		});
	} catch (requestError) {
		const err = requestError as { message?: string; response?: { status?: number; data?: unknown } };
		const status = err.response?.status;
		const data = err.response?.data;
		throw new Error(
			status
				? `Token exchange failed (HTTP ${status}). URL: ${tokenUrl} | Response: ${typeof data === 'string' ? data : JSON.stringify(data)}`
				: `Token exchange network error. URL: ${tokenUrl} | Detail: ${err.message}`,
		);
	}
	const tokenResponseBody =
		typeof tokenResponse === 'string' ? tokenResponse : JSON.stringify(tokenResponse);

	// --- Parse and validate response ---
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	let parsed: any;
	try {
		parsed = JSON.parse(tokenResponseBody);
	} catch {
		throw new Error(
			`Token response is not valid JSON. Body: ${tokenResponseBody.substring(0, 200)}`,
		);
	}

	if (!parsed || !parsed.access_token) {
		throw new Error(
			`Token response missing access_token. Full response: ${JSON.stringify(parsed)}`,
		);
	}

	const accessToken = parsed.access_token as string;
	return accessToken;
}

// ---------------------------------------------------------------------------
// Credential class
// ---------------------------------------------------------------------------

export class NetSuiteInvoqApi implements ICredentialType {
	name = 'netSuiteInvoqApi';
	displayName = 'NetSuite Client Credentials (Certificate) API';

	icon: Icon = { light: 'file:../nodes/NetSuite/netsuite.svg', dark: 'file:../nodes/NetSuite/netsuite.svg' };
	documentationUrl = 'https://github.com/invoqtech/n8n-nodes-netsuite#netsuite-setup';

	properties: INodeProperties[] = [
		{
			displayName: 'Account ID',
			name: 'accountId',
			type: 'string',
			default: '',
			placeholder: '1234567_SB1',
			description:
				'Your NetSuite Account ID (e.g. 1234567 or 1234567_SB1 for sandbox). Found under Setup > Company > Company Information.',
			required: true,
		},
		{
			displayName: 'Consumer Key',
			name: 'consumerKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description:
				'The Consumer Key from the integration record in NetSuite. Generated when creating an integration record.',
			required: true,
		},
		{
			displayName: 'Certificate ID',
			name: 'certificateId',
			type: 'string',
			default: '',
			description:
				'The Certificate ID (kid) from Setup > Integration > OAuth 2.0 Client Credentials (M2M) Setup in NetSuite.',
			required: true,
		},
		{
			displayName: 'Certificate Private Key (PEM)',
			name: 'privateKey',
			type: 'string',
			typeOptions: { password: true, rows: 5 },
			default: '',
			placeholder: '-----BEGIN PRIVATE KEY-----\n...your key here...\n-----END PRIVATE KEY-----',
			description:
				'The private key in PEM format used to sign the JWT assertion. This is the private key of the certificate uploaded to NetSuite. Paste the entire PEM content including BEGIN/END lines.',
			required: true,
		},
		{
			// n8n fills this through preAuthentication and refreshes it on a 401.
			displayName: 'Access Token',
			name: 'accessToken',
			type: 'hidden',
			typeOptions: { expirable: true, password: true },
			default: '',
		},
		{
			displayName: 'Max Concurrent Requests',
			name: 'maxConcurrentRequests',
			type: 'number',
			default: 0,
			typeOptions: { minValue: 0 },
			description:
				'How many requests to this account may run at the same time from this n8n instance; further requests wait their turn. 0 means no limit. NetSuite rejects requests above the account\'s concurrency limit and asks for a 60 second wait, so set this just under that limit (Setup > Integration > Integration Governance). With queue-mode workers the limit applies to each worker separately.',
		},
		{
			displayName: 'Automatic Certificate Rotation (Experimental)',
			name: 'rotationEnabled',
			type: 'boolean',
			default: false,
			description:
				'Whether n8n should replace the certificate before it expires: it generates a new key pair, uploads the certificate to NetSuite, switches to it once a token is issued with it, and revokes the old one on the next token refresh. Do not enable when this credential\'s values come from external secrets or the certificate is shared with another n8n instance. See the README.',
		},
		{
			displayName: 'Rotate Before Expiry (Days)',
			name: 'rotateBeforeDays',
			type: 'number',
			default: 30,
			typeOptions: { minValue: 1, maxValue: 365 },
			displayOptions: { show: { rotationEnabled: [true] } },
		},
		{
			displayName: 'Role ID',
			name: 'roleId',
			type: 'string',
			default: '',
			placeholder: '1033',
			description:
				'Internal ID of the role in the current certificate mapping. The new certificate is uploaded with the same role and entity.',
			displayOptions: { show: { rotationEnabled: [true] } },
		},
		{
			displayName: 'Entity ID',
			name: 'entityId',
			type: 'string',
			default: '',
			placeholder: '-5',
			description: 'Internal ID of the user (entity) in the current certificate mapping',
			displayOptions: { show: { rotationEnabled: [true] } },
		},
		// Rotation state, written back by preAuthentication. Not shown in the UI.
		{
			displayName: 'Certificate Expires At',
			name: 'certificateExpiresAt',
			type: 'hidden',
			// Not secret; the linter treats any "certificate" field as sensitive.
			typeOptions: { password: true },
			default: '',
		},
		{
			displayName: 'Previous Certificate ID',
			name: 'previousCertificateId',
			type: 'hidden',
			default: '',
		},
		{
			displayName: 'Rotated Key Fingerprint',
			name: 'rotatedKeyFingerprint',
			type: 'hidden',
			default: '',
		},
		{
			displayName: 'Rotation Status',
			name: 'rotationStatus',
			type: 'hidden',
			default: '',
		},
	];

	// -----------------------------------------------------------------------
	// preAuthentication — n8n runs this when the expirable accessToken is
	// empty or a request returns 401, and stores the result on the credential.
	// -----------------------------------------------------------------------
	async preAuthentication(
		this: IHttpRequestHelper,
		credentials: ICredentialDataDecryptedObject,
	): Promise<IDataObject> {
		if (!credentials.rotationEnabled) {
			const accessToken = await exchangeForAccessToken(this, credentials);
			return { accessToken };
		}
		// Experimental certificate rotation: see nodes/NetSuite/certificates.ts.
		// n8n persists every field returned here (except fields whose stored value
		// is an expression), which is what lets the new key replace the old one.
		return await preAuthenticateWithRotation(
			{
				accountId: credentials.accountId as string,
				consumerKey: credentials.consumerKey as string,
				certificateId: credentials.certificateId as string,
				privateKey: normalizePem(String(credentials.privateKey ?? '')),
				rotationEnabled: true,
				rotateBeforeDays: credentials.rotateBeforeDays as number,
				roleId: credentials.roleId as string,
				entityId: credentials.entityId as string,
				certificateExpiresAt: credentials.certificateExpiresAt as string,
				previousCertificateId: credentials.previousCertificateId as string,
				rotatedKeyFingerprint: credentials.rotatedKeyFingerprint as string,
			},
			{
				mintToken: async (key) => await exchangeForAccessToken(this, { ...credentials, ...key }),
				request: async (options, token) =>
					await this.helpers.httpRequest({
						...options,
						headers: { ...(options.headers ?? {}), Authorization: `Bearer ${token}` },
					}),
			},
		);
	}

	// -----------------------------------------------------------------------
	// authenticate — attaches the bearer token to every request.
	// -----------------------------------------------------------------------
	authenticate: IAuthenticate = async (
		credentials: ICredentialDataDecryptedObject,
		requestOptions: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> => {
		const accessToken = credentials.accessToken as string | undefined;
		if (!accessToken) {
			throw new Error(
				'NetSuite access token is missing. Re-save the credential and run the request again.',
			);
		}
		requestOptions.headers = {
			...(requestOptions.headers ?? {}),
			Authorization: `Bearer ${accessToken}`,
		};
		return requestOptions;
	};

	// -----------------------------------------------------------------------
	// test — declarative test request.  Uses split/join instead of regex
	// (safer inside n8n expression engine).
	// -----------------------------------------------------------------------
	test: ICredentialTestRequest = {
		request: {
			baseURL:
				'=https://{{$credentials.accountId.trim().toLowerCase().split("_").join("-")}}.suitetalk.api.netsuite.com',
			// select= limits the catalog to one record type: a fast check of
			// authentication and REST Web Services access, not the full catalog.
			url: '/services/rest/record/v1/metadata-catalog',
			qs: { select: 'customer' },
			method: 'GET',
			headers: {
				Prefer: 'transient',
			},
		},
	};
}
