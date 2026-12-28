// A passkey authenticator in software, for tests: a P-256 key, and the bytes a
// browser and a platform authenticator give a page (client data JSON,
// authenticator data, a DER ECDSA signature over authenticator data and the
// client data's hash), built as WebAuthn Level 2 lays them out. It stands in
// for Touch ID at the boundary mn doesn't own: mn's verification is the code
// under test.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { AssertionResponse, RegistrationResponse } from '@kuiralabs/midnight-connect';

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

export interface AuthenticatorOptions {
  /** Flags byte: user present 0x01, user verified 0x04; default both. */
  readonly flags?: number;
  /** The relying party id the authenticator signs for; default the one asked. */
  readonly rpId?: string;
  /** The page origin the browser reports; default the one asked. */
  readonly origin?: string;
  /** The client data's type; default webauthn.create / webauthn.get. */
  readonly type?: string;
}

export interface SoftwareAuthenticator {
  readonly id: string;
  readonly privateKey: KeyObject;
  /** The next sign count it gives (it counts up); set it to replay an old one. */
  signCount: number;
  register(challenge: Uint8Array, rp: { rpId: string; origin: string }, options?: AuthenticatorOptions): RegistrationResponse;
  assert(challenge: Uint8Array, rp: { rpId: string; origin: string }, options?: AuthenticatorOptions): AssertionResponse;
}

export function softwareAuthenticator(): SoftwareAuthenticator {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = b64url(randomBytes(16));
  const authData = (rpId: string, flags: number, count: number): Buffer => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(count);
    return Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), counter]);
  };
  const clientData = (type: string, challenge: Uint8Array, origin: string): Buffer =>
    Buffer.from(JSON.stringify({ type, challenge: b64url(challenge), origin, crossOrigin: false }), 'utf8');
  const self: SoftwareAuthenticator = {
    id,
    privateKey,
    signCount: 1,
    register(challenge, rp, options = {}) {
      return {
        id,
        clientDataJSON: b64url(clientData(options.type ?? 'webauthn.create', challenge, options.origin ?? rp.origin)),
        authenticatorData: b64url(authData(options.rpId ?? rp.rpId, (options.flags ?? 0x05) | 0x40, 0)),
        publicKey: b64url(publicKey.export({ format: 'der', type: 'spki' })),
        publicKeyAlgorithm: -7,
      };
    },
    assert(challenge, rp, options = {}) {
      const data = authData(options.rpId ?? rp.rpId, options.flags ?? 0x05, self.signCount++);
      const client = clientData(options.type ?? 'webauthn.get', challenge, options.origin ?? rp.origin);
      const signature = sign('sha256', Buffer.concat([data, createHash('sha256').update(client).digest()]), privateKey);
      return { id, clientDataJSON: b64url(client), authenticatorData: b64url(data), signature: b64url(signature) };
    },
  };
  return self;
}
