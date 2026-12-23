// Certificate management for the OAuth 2.0 client credentials (M2M) flow.
//
// EXPERIMENTAL. The three endpoints below come from an Oracle developer blog;
// their response shapes are UNVERIFIED, so every parser here is tolerant and
// fails with a precise message. See VERIFY_IN_SANDBOX.md.
//
//   List:   GET  {suitetalk}/services/rest/auth/oauth2/v1/clients/{clientId}/certificates
//   Upload: POST {same path}  { fileContent: <PEM certificate>, role, entity }
//   Revoke: POST {same path}/{certificateId}/revoke
//
// Everything is a pure function or takes an injected request function, so it
// can be unit-tested without NetSuite and without n8n.

import * as crypto from 'crypto';
import type { IDataObject, IHttpRequestOptions } from 'n8n-workflow';

import { buildSuiteTalkBaseUrl, extractIdFromLocation, extractStatusCode, getHeader } from './utils';

// ---------------------------------------------------------------------------
// DER / X.509 encoding (no dependencies)
// ---------------------------------------------------------------------------

function derLength(length: number): Buffer {
	if (length < 0x80) return Buffer.from([length]);
	const bytes: number[] = [];
	for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
	return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const derSequence = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const derSet = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));
const derNull = () => Buffer.from([0x05, 0x00]);
const derBoolean = (value: boolean) => Buffer.from([0x01, 0x01, value ? 0xff : 0x00]);
const derOctetString = (content: Buffer) => tlv(0x04, content);
const derBitString = (content: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0x00]), content]));
const derUtf8String = (text: string) => tlv(0x0c, Buffer.from(text, 'utf8'));
const derExplicit = (tagNumber: number, content: Buffer) => tlv(0xa0 + tagNumber, content);

/** Unsigned big-endian integer, minimally encoded and kept positive */
function derInteger(value: Buffer | number): Buffer {
	let bytes = typeof value === 'number' ? Buffer.from([value]) : Buffer.from(value);
	let start = 0;
	while (start < bytes.length - 1 && bytes[start] === 0) start++;
	bytes = bytes.subarray(start);
	if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
	return tlv(0x02, bytes);
}

function derOid(oid: string): Buffer {
	const arcs = oid.split('.').map((a) => Number.parseInt(a, 10));
	const out: number[] = [40 * arcs[0] + arcs[1]];
	for (const arc of arcs.slice(2)) {
		const chunk: number[] = [arc & 0x7f];
		for (let n = Math.floor(arc / 128); n > 0; n = Math.floor(n / 128)) chunk.unshift((n & 0x7f) | 0x80);
		out.push(...chunk);
	}
	return tlv(0x06, Buffer.from(out));
}

/** UTCTime for 1950-2049 (RFC 5280), GeneralizedTime otherwise */
function derTime(date: Date): Buffer {
	const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
	const digits = iso.slice(0, 19).replace(/[-:T]/g, '');
	const year = date.getUTCFullYear();
	if (year >= 1950 && year < 2050) return tlv(0x17, Buffer.from(`${digits.slice(2)}Z`, 'ascii'));
	return tlv(0x18, Buffer.from(`${digits}Z`, 'ascii'));
}

const OID = {
	sha256WithRSAEncryption: '1.2.840.113549.1.1.11',
	commonName: '2.5.4.3',
	basicConstraints: '2.5.29.19',
	subjectKeyIdentifier: '2.5.29.14',
	authorityKeyIdentifier: '2.5.29.35',
};

function derName(commonName: string): Buffer {
	return derSequence(derSet(derSequence(derOid(OID.commonName), derUtf8String(commonName))));
}

function derExtension(oid: string, critical: boolean, value: Buffer): Buffer {
	return derSequence(derOid(oid), ...(critical ? [derBoolean(true)] : []), derOctetString(value));
}

function toPem(label: string, der: Buffer): string {
	const b64 = der.toString('base64');
	const lines: string[] = [];
	for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
	return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** SHA-256 of the DER SubjectPublicKeyInfo, hex. Accepts a private or public key PEM. */
export function publicKeyFingerprint(keyPem: string | crypto.KeyObject): string {
	const key =
		typeof keyPem !== 'string' && keyPem.type === 'public' ? keyPem : crypto.createPublicKey(keyPem);
	const spki = key.export({ type: 'spki', format: 'der' });
	return crypto.createHash('sha256').update(spki).digest('hex');
}

export interface GeneratedCertificate {
	privateKeyPem: string;
	certificatePem: string;
	notBefore: Date;
	notAfter: Date;
	fingerprint: string;
}

/** NetSuite accepts certificates valid for at most two years; stay under it */
export const MAX_CERTIFICATE_DAYS = 720;

/**
 * Generate an RSA key pair and a self-signed X.509 v3 certificate
 * (sha256WithRSAEncryption, basicConstraints CA:TRUE critical, subject and
 * authority key identifiers: the same profile `openssl req -x509` produces).
 */
export function generateKeyPairAndCertificate(opts: {
	commonName: string;
	days: number;
	modulusLength?: number;
	now?: Date;
}): GeneratedCertificate {
	const days = Math.max(1, Math.min(MAX_CERTIFICATE_DAYS, Math.floor(opts.days)));
	const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
		modulusLength: opts.modulusLength ?? 4096,
		publicExponent: 0x10001,
	});
	const now = opts.now ?? new Date();
	// Start five minutes back so a slightly fast NetSuite clock still accepts it
	const notBefore = new Date(Math.floor(now.getTime() / 1000) * 1000 - 5 * 60 * 1000);
	const notAfter = new Date(notBefore.getTime() + days * 24 * 60 * 60 * 1000);

	const spki = publicKey.export({ type: 'spki', format: 'der' });
	// subjectPublicKey BIT STRING content: skip the AlgorithmIdentifier in the SPKI
	const keyId = crypto.createHash('sha1').update(subjectPublicKeyBits(spki)).digest();

	const serial = crypto.randomBytes(16);
	serial[0] = (serial[0] & 0x7f) | 0x40;

	const algorithm = derSequence(derOid(OID.sha256WithRSAEncryption), derNull());
	const name = derName(opts.commonName);
	const extensions = derExplicit(
		3,
		derSequence(
			derExtension(OID.basicConstraints, true, derSequence(derBoolean(true))),
			derExtension(OID.subjectKeyIdentifier, false, derOctetString(keyId)),
			derExtension(OID.authorityKeyIdentifier, false, derSequence(tlv(0x80, keyId))),
		),
	);
	const tbs = derSequence(
		derExplicit(0, derInteger(2)),
		derInteger(serial),
		algorithm,
		name,
		derSequence(derTime(notBefore), derTime(notAfter)),
		name,
		spki,
		extensions,
	);
	const signature = crypto.sign('sha256', tbs, privateKey);
	const certificate = derSequence(tbs, algorithm, derBitString(signature));

	return {
		privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
		certificatePem: toPem('CERTIFICATE', certificate),
		notBefore,
		notAfter,
		fingerprint: publicKeyFingerprint(publicKey),
	};
}

/** Read one DER TLV header: returns [contentStart, contentLength] */
function readTlv(der: Buffer, offset: number): [number, number] {
	let pos = offset + 1;
	let length = der[pos++];
	if (length & 0x80) {
		const count = length & 0x7f;
		length = 0;
		for (let k = 0; k < count; k++) length = length * 256 + der[pos++];
	}
	return [pos, length];
}

/** The bytes of the subjectPublicKey BIT STRING (without the unused-bits byte) */
function subjectPublicKeyBits(spki: Buffer): Buffer {
	const [seqStart] = readTlv(spki, 0);
	const [algStart, algLength] = readTlv(spki, seqStart);
	const bitStringOffset = algStart + algLength;
	const [bitsStart, bitsLength] = readTlv(spki, bitStringOffset);
	return spki.subarray(bitsStart + 1, bitsStart + bitsLength);
}

// ---------------------------------------------------------------------------
// API wrappers
// ---------------------------------------------------------------------------

/** Injected HTTP function. Must honour returnFullResponse when it is set. */
export type CertificateRequest = (options: IHttpRequestOptions) => Promise<unknown>;

interface FullResponse {
	body?: unknown;
	headers?: Record<string, unknown>;
	statusCode?: number;
}

function isFullResponse(value: unknown): value is FullResponse {
	return Boolean(value && typeof value === 'object' && 'statusCode' in value && 'headers' in value);
}

function parseMaybeJson(value: unknown): unknown {
	if (typeof value !== 'string') return value;
	const text = value.trim();
	if (!text) return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return value;
	}
}

export function certificatesUrl(accountId: string, clientId: string): string {
	return `${buildSuiteTalkBaseUrl(accountId)}/auth/oauth2/v1/clients/${encodeURIComponent(
		String(clientId).trim(),
	)}/certificates`;
}

/** Normalise a list response into an array of certificate objects */
export function parseCertificateList(response: unknown): IDataObject[] {
	const body = parseMaybeJson(isFullResponse(response) ? response.body : response);
	if (Array.isArray(body)) return body as IDataObject[];
	if (body && typeof body === 'object') {
		const obj = body as IDataObject;
		for (const key of ['items', 'certificates', 'data', 'results']) {
			if (Array.isArray(obj[key])) return obj[key] as IDataObject[];
		}
		return Object.keys(obj).length ? [obj] : [];
	}
	return [];
}

// NetSuite's list uses certificate_id and valid_until (seen in a sandbox, 2026-12-23)
const ID_KEYS = ['certificate_id', 'certificateId', 'id', 'kid', 'certificateID', 'certId'];
const EXPIRY_KEYS = [
	'valid_until',
	'validUntil',
	'validTo',
	'endDate',
	'expirationDate',
	'expiryDate',
	'expiresAt',
	'expires',
	'notAfter',
	'end_date',
];

export function certificateIdOf(entry: IDataObject | undefined): string | undefined {
	if (!entry) return undefined;
	for (const key of ID_KEYS) {
		const v = entry[key];
		if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
	}
	return undefined;
}

function parseDate(value: unknown): Date | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	const d = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(String(value));
	return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Expiry date of the certificate whose id (any of certificateId / id / kid) matches */
export function findCertificateExpiry(list: IDataObject[], certificateId: string): Date | undefined {
	const wanted = String(certificateId).trim();
	const entry = list.find((e) => ID_KEYS.some((k) => e[k] !== undefined && String(e[k]).trim() === wanted));
	if (!entry) return undefined;
	for (const key of EXPIRY_KEYS) {
		const d = parseDate(entry[key]);
		if (d) return d;
	}
	return undefined;
}

export async function listCertificates(
	request: CertificateRequest,
	accountId: string,
	clientId: string,
): Promise<IDataObject[]> {
	const response = await request({ method: 'GET', url: certificatesUrl(accountId, clientId), json: true });
	return parseCertificateList(response);
}

function numericOrString(value: string): number | string {
	const v = String(value).trim();
	return /^-?\d+$/.test(v) ? Number(v) : v;
}

/** Upload a PEM certificate; returns the new certificate ID */
export async function uploadCertificate(
	request: CertificateRequest,
	accountId: string,
	clientId: string,
	upload: { certificatePem: string; roleId: string; entityId: string },
): Promise<string> {
	const response = await request({
		method: 'POST',
		url: certificatesUrl(accountId, clientId),
		body: {
			fileContent: upload.certificatePem,
			role: numericOrString(upload.roleId),
			entity: numericOrString(upload.entityId),
		},
		headers: { 'Content-Type': 'application/json' },
		json: true,
		returnFullResponse: true,
	});
	const full = isFullResponse(response) ? response : { body: response, headers: {} };
	const body = parseMaybeJson(full.body);
	const fromBody =
		body && typeof body === 'object' && !Array.isArray(body)
			? (certificateIdOf(body as IDataObject) ??
				certificateIdOf((body as IDataObject).certificate as IDataObject | undefined))
			: undefined;
	const id = fromBody ?? extractIdFromLocation(getHeader(full.headers, 'location'));
	if (!id) {
		const preview = typeof body === 'string' ? body : JSON.stringify(body ?? null);
		throw new Error(
			`NetSuite accepted the certificate upload (HTTP ${full.statusCode ?? '?'}) but returned no certificate ID: ` +
				`looked for ${ID_KEYS.slice(0, 3).join(', ')} in the body and for a Location header. ` +
				`Body: ${String(preview).slice(0, 300)}`,
		);
	}
	return id;
}

export async function revokeCertificate(
	request: CertificateRequest,
	accountId: string,
	clientId: string,
	certificateId: string,
): Promise<unknown> {
	return await request({
		method: 'POST',
		url: `${certificatesUrl(accountId, clientId)}/${encodeURIComponent(String(certificateId).trim())}/revoke`,
		json: true,
	});
}

// ---------------------------------------------------------------------------
// Rotation state machine (runs inside the credential's preAuthentication)
// ---------------------------------------------------------------------------

export interface RotationCredentials {
	accountId: string;
	consumerKey: string;
	certificateId: string;
	privateKey: string;
	rotationEnabled?: boolean;
	rotateBeforeDays?: number;
	roleId?: string;
	entityId?: string;
	certificateExpiresAt?: string;
	previousCertificateId?: string;
	rotatedKeyFingerprint?: string;
}

export interface RotationDeps {
	/** Exchange a signed JWT for an access token with the given key and certificate */
	mintToken: (key: { certificateId: string; privateKey: string }) => Promise<string>;
	/** HTTP call authorised with the given bearer token */
	request: (options: IHttpRequestOptions, accessToken: string) => Promise<unknown>;
	generate?: (opts: { commonName: string; days: number }) => GeneratedCertificate;
	now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function fingerprintOrUndefined(pem: string): string | undefined {
	try {
		return publicKeyFingerprint(pem);
	} catch {
		return undefined;
	}
}

function errorText(error: unknown): string {
	return String((error as Error)?.message ?? error).slice(0, 300);
}

/**
 * preAuthentication with opt-in certificate rotation. Always returns a usable
 * accessToken; any rotation failure is reported in `rotationStatus` and never
 * fails the user's request.
 *
 * Phase A (no rotation pending, certificate within the renewal window):
 *   mint a token with the current key, generate a new key pair, upload the
 *   certificate, mint a token with the NEW key to prove it works, and return
 *   the new key, certificate ID and expiry plus previousCertificateId. n8n
 *   stores these. Nothing is revoked yet.
 * Phase B (next run, previousCertificateId set): the credential now comes from
 *   storage. Only if the stored key is the rotated one (fingerprint match) and
 *   the certificate ID changed is the old certificate revoked; that proves the
 *   save succeeded. If revoke fails the field is kept and retried next time.
 */
export async function preAuthenticateWithRotation(
	creds: RotationCredentials,
	deps: RotationDeps,
): Promise<IDataObject> {
	const now = deps.now ? deps.now() : Date.now();
	const stamp = new Date(now).toISOString();
	const previous = String(creds.previousCertificateId ?? '').trim();
	const canRollBack =
		Boolean(creds.rotationEnabled) && Boolean(previous) && previous !== String(creds.certificateId).trim();
	const current = deps.mintToken({ certificateId: creds.certificateId, privateKey: creds.privateKey });
	// Without a pending rotation a token failure surfaces exactly as before.
	const accessToken = canRollBack ? await current.catch(() => undefined) : await current;
	if (accessToken === undefined) {
		// A rotation saved the new certificate ID but not the new private key
		// (n8n does not overwrite a field whose stored value is an expression).
		// The old certificate has not been revoked yet, so go back to it and
		// switch rotation off rather than leave the credential unusable.
		const rolledBack = await deps
			.mintToken({ certificateId: previous, privateKey: creds.privateKey })
			.catch(() => undefined);
		// Neither certificate works: report the failure for the current one.
		if (rolledBack === undefined) return { accessToken: await current };
		return {
			accessToken: rolledBack,
			certificateId: previous,
			previousCertificateId: '',
			rotatedKeyFingerprint: '',
			certificateExpiresAt: '',
			rotationEnabled: false,
			rotationStatus: `${stamp} Rotation rolled back and switched off: the new private key was not saved (is the key an expression or external secret?). Back on certificate ${previous}; revoke unused certificate ${creds.certificateId} in NetSuite.`,
		};
	}
	if (!creds.rotationEnabled) return { accessToken };

	const clientId = creds.consumerKey;
	const call = (options: IHttpRequestOptions) => deps.request(options, accessToken);

	// ---- Phase B: finish a rotation -----------------------------------------
	if (previous) {
		const currentFingerprint = fingerprintOrUndefined(creds.privateKey);
		const consistent =
			previous !== String(creds.certificateId).trim() &&
			Boolean(currentFingerprint) &&
			currentFingerprint === creds.rotatedKeyFingerprint;
		if (!consistent) {
			// The stored key is not the one we generated (expression-sourced value,
			// edited by hand, or the save did not happen). Revoking now could lock
			// the credential out, so abandon the pending revoke and re-learn expiry.
			return {
				accessToken,
				previousCertificateId: '',
				rotatedKeyFingerprint: '',
				certificateExpiresAt: '',
				rotationEnabled: false,
				rotationStatus: `${stamp} Rotation switched off. Did not revoke certificate ${previous}: the stored private key or certificate ID is not the rotated one. Revoke the unused certificate in NetSuite by hand once you have confirmed which one is in use.`,
			};
		}
		try {
			await revokeCertificate(call, creds.accountId, clientId, previous);
		} catch (error) {
			if (extractStatusCode(error) !== 404) {
				return {
					accessToken,
					rotationStatus: `${stamp} Revoking old certificate ${previous} failed, will retry: ${errorText(error)}`,
				};
			}
		}
		return {
			accessToken,
			previousCertificateId: '',
			rotatedKeyFingerprint: '',
			rotationStatus: `${stamp} Rotation complete: now using certificate ${creds.certificateId}; revoked ${previous}.`,
		};
	}

	// ---- Learn the current certificate's expiry -----------------------------
	const expiresAt = Date.parse(String(creds.certificateExpiresAt ?? ''));
	if (Number.isNaN(expiresAt)) {
		try {
			const list = await listCertificates(call, creds.accountId, clientId);
			const expiry = findCertificateExpiry(list, creds.certificateId);
			if (!expiry) {
				return {
					accessToken,
					rotationStatus: `${stamp} Could not find an expiry date for certificate ${creds.certificateId} in the certificate list; rotation is waiting.`,
				};
			}
			return {
				accessToken,
				certificateExpiresAt: expiry.toISOString(),
				rotationStatus: `${stamp} Certificate ${creds.certificateId} expires ${expiry.toISOString()}.`,
			};
		} catch (error) {
			return { accessToken, rotationStatus: `${stamp} Listing certificates failed: ${errorText(error)}` };
		}
	}

	const windowDays = Number(creds.rotateBeforeDays ?? 30);
	if (expiresAt - now > (Number.isFinite(windowDays) ? windowDays : 30) * DAY_MS) return { accessToken };

	// ---- Phase A: upload and prove a new certificate ------------------------
	const roleId = String(creds.roleId ?? '').trim();
	const entityId = String(creds.entityId ?? '').trim();
	if (!roleId || !entityId) {
		return { accessToken, rotationStatus: `${stamp} Rotation is due but Role ID or Entity ID is empty.` };
	}

	let generated: GeneratedCertificate;
	let newCertificateId: string;
	try {
		const generate = deps.generate ?? generateKeyPairAndCertificate;
		generated = generate({
			commonName: `n8n NetSuite ${creds.accountId.trim()} ${stamp.slice(0, 10)}`,
			days: MAX_CERTIFICATE_DAYS,
		});
		newCertificateId = await uploadCertificate(call, creds.accountId, clientId, {
			certificatePem: generated.certificatePem,
			roleId,
			entityId,
		});
	} catch (error) {
		return { accessToken, rotationStatus: `${stamp} Certificate upload failed, still using the old one: ${errorText(error)}` };
	}

	let newToken: string;
	try {
		newToken = await deps.mintToken({ certificateId: newCertificateId, privateKey: generated.privateKeyPem });
	} catch (error) {
		// Never point the credential at an unproven key. Withdraw the unused upload.
		let cleanup = '';
		try {
			await revokeCertificate(call, creds.accountId, clientId, newCertificateId);
		} catch (revokeError) {
			cleanup = ` Revoking the unused certificate ${newCertificateId} also failed: ${errorText(revokeError)}`;
		}
		return {
			accessToken,
			rotationStatus: `${stamp} New certificate ${newCertificateId} was uploaded but could not obtain a token, kept the old one: ${errorText(error)}.${cleanup}`,
		};
	}

	return {
		accessToken: newToken,
		privateKey: generated.privateKeyPem,
		certificateId: newCertificateId,
		certificateExpiresAt: generated.notAfter.toISOString(),
		previousCertificateId: String(creds.certificateId).trim(),
		rotatedKeyFingerprint: generated.fingerprint,
		rotationStatus: `${stamp} Switched to new certificate ${newCertificateId}; old certificate ${creds.certificateId} will be revoked on the next token refresh.`,
	};
}
