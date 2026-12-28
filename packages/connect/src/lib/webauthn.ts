// WebAuthn, as mn serve's approval page uses it (W3C Web Authentication Level 2):
// checking a passkey's registration, and an assertion that a person present
// (user verified) approved one challenge. ES256 (P-256) only, the platform
// authenticators' default. Node's crypto only: the browser gives the key as
// SPKI (getPublicKey()), so no CBOR is read.

import { createHash, createPublicKey, verify } from 'node:crypto';

/** COSE algorithm -7: ECDSA with SHA-256 on P-256. */
export const ES256 = -7;

/** Authenticator data flags (§6.1): user present, user verified. */
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;

/** What a page can be asked to prove, and where: the relying party (`localhost`) and the page's origin. */
export interface RelyingParty {
  readonly rpId: string;
  readonly origin: string;
}

/** Why a registration or an assertion was refused. */
export class WebAuthnError extends Error {
  override readonly name = 'WebAuthnError';
}

export const toBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
export const fromBase64Url = (text: string): Buffer => Buffer.from(text, 'base64url');

interface AuthenticatorData {
  readonly rpIdHash: Buffer;
  readonly flags: number;
  readonly signCount: number;
}

function parseAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw new WebAuthnError(`authenticator data is ${data.length} bytes, shorter than the 37 it always holds`);
  return { rpIdHash: data.subarray(0, 32), flags: data[32]!, signCount: data.readUInt32BE(33) };
}

/** The client data's type, challenge and origin checked against what was asked (§7.1 steps 7-9, §7.2 steps 11-13). */
function checkClientData(clientDataJSON: Buffer, type: string, challenge: Uint8Array, rp: RelyingParty): void {
  let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    client = JSON.parse(clientDataJSON.toString('utf8')) as typeof client;
  } catch {
    throw new WebAuthnError('the client data is not JSON');
  }
  if (client.type !== type) throw new WebAuthnError(`the client data is for ${String(client.type)}, not ${type}`);
  if (client.challenge !== toBase64Url(challenge)) throw new WebAuthnError('the client data answers another challenge');
  if (client.origin !== rp.origin) throw new WebAuthnError(`the client data comes from ${String(client.origin)}, not ${rp.origin}`);
  if (client.crossOrigin === true) throw new WebAuthnError('the client data comes from a cross-origin frame');
}

/** The authenticator data's RP id hash, and a person both present and verified (§7.1 steps 13-15, §7.2 steps 15-17). */
function checkAuthenticatorData(auth: AuthenticatorData, rp: RelyingParty): void {
  if (!auth.rpIdHash.equals(createHash('sha256').update(rp.rpId).digest())) throw new WebAuthnError(`the authenticator signed for another relying party than ${rp.rpId}`);
  if ((auth.flags & FLAG_UP) === 0) throw new WebAuthnError('the authenticator says no one was present');
  if ((auth.flags & FLAG_UV) === 0) throw new WebAuthnError('the authenticator did not verify the person (no Touch ID, PIN or the like)');
}

/** A passkey as kept: its credential id, its public key (SPKI, DER) and the last sign count it gave. */
export interface PasskeyCredential {
  readonly id: string;
  readonly publicKey: string;
  readonly signCount: number;
}

/** What the page sends after `navigator.credentials.create()`, each binary as base64url. */
export interface RegistrationResponse {
  readonly id: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly publicKey: string;
  readonly publicKeyAlgorithm: number;
}

/** Checks a registration for `challenge` and returns the credential to keep. Throws WebAuthnError. */
export function verifyRegistration(response: RegistrationResponse, challenge: Uint8Array, rp: RelyingParty): PasskeyCredential {
  if (response.publicKeyAlgorithm !== ES256) throw new WebAuthnError(`the passkey uses COSE algorithm ${response.publicKeyAlgorithm}; mn takes ES256 (-7) only`);
  checkClientData(fromBase64Url(response.clientDataJSON), 'webauthn.create', challenge, rp);
  const auth = parseAuthenticatorData(fromBase64Url(response.authenticatorData));
  checkAuthenticatorData(auth, rp);
  const spki = fromBase64Url(response.publicKey);
  let key;
  try {
    key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch {
    throw new WebAuthnError('the passkey\'s public key is not a SPKI key');
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new WebAuthnError('the passkey\'s public key is not a P-256 key');
  if (response.id === '' || fromBase64Url(response.id).length === 0) throw new WebAuthnError('the passkey has no credential id');
  return { id: response.id, publicKey: spki.toString('base64'), signCount: auth.signCount };
}

/** What the page sends after `navigator.credentials.get()`, each binary as base64url. */
export interface AssertionResponse {
  readonly id: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
}

/**
 * Checks an assertion over `challenge` by one of `credentials` (§7.2) and
 * returns that credential with its new sign count. A sign count that doesn't
 * rise above the one kept is refused (a cloned authenticator), unless both
 * are 0 (an authenticator that keeps none). Throws WebAuthnError.
 */
export function verifyAssertion(response: AssertionResponse, challenge: Uint8Array, rp: RelyingParty, credentials: readonly PasskeyCredential[]): PasskeyCredential {
  const credential = credentials.find((c) => c.id === response.id);
  if (credential === undefined) throw new WebAuthnError('the passkey used is not one registered with mn serve (mn serve passkey list)');
  const clientDataJSON = fromBase64Url(response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.get', challenge, rp);
  const authenticatorData = fromBase64Url(response.authenticatorData);
  const auth = parseAuthenticatorData(authenticatorData);
  checkAuthenticatorData(auth, rp);
  const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]);
  const key = createPublicKey({ key: Buffer.from(credential.publicKey, 'base64'), format: 'der', type: 'spki' });
  if (!verify('sha256', signed, key, fromBase64Url(response.signature))) throw new WebAuthnError('the passkey\'s signature does not verify');
  if ((auth.signCount !== 0 || credential.signCount !== 0) && auth.signCount <= credential.signCount) {
    throw new WebAuthnError(`the passkey's sign count went from ${credential.signCount} to ${auth.signCount}, not up: it may have been copied`);
  }
  return { ...credential, signCount: auth.signCount };
}
