// The passkey checks of mn serve's approval page, against a software
// authenticator that gives the bytes a browser and Touch ID give.

import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { verifyAssertion, verifyRegistration, WebAuthnError, type PasskeyCredential } from '../lib/webauthn.ts';
import { softwareAuthenticator } from '../../../../test-support/software-authenticator.ts';

const RP = { rpId: 'localhost', origin: 'http://localhost:9932' };

function registered(): { authenticator: ReturnType<typeof softwareAuthenticator>; credential: PasskeyCredential } {
  const authenticator = softwareAuthenticator();
  const challenge = randomBytes(32);
  return { authenticator, credential: verifyRegistration(authenticator.register(challenge, RP), challenge, RP) };
}

describe('verifyRegistration', () => {
  it('keeps the passkey\'s id and SPKI key from a registration for the challenge asked', () => {
    const authenticator = softwareAuthenticator();
    const challenge = randomBytes(32);
    const credential = verifyRegistration(authenticator.register(challenge, RP), challenge, RP);
    expect(credential).toEqual({ id: authenticator.id, publicKey: expect.any(String), signCount: 0 });
  });

  it.each([
    ['another challenge', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => a.register(randomBytes(32), RP), 'answers another challenge'],
    ['another origin', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => a.register(c, RP, { origin: 'http://evil.example' }), 'comes from http://evil.example'],
    ['an assertion\'s client data', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => a.register(c, RP, { type: 'webauthn.get' }), 'is for webauthn.get'],
    ['another relying party', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => a.register(c, RP, { rpId: 'evil.example' }), 'another relying party'],
    ['no user verification', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => a.register(c, RP, { flags: 0x01 }), 'did not verify the person'],
    ['no user present', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => a.register(c, RP, { flags: 0x04 }), 'no one was present'],
    ['another algorithm', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => ({ ...a.register(c, RP), publicKeyAlgorithm: -257 }), 'ES256 (-7) only'],
    ['a key on another curve', (a: ReturnType<typeof softwareAuthenticator>, c: Buffer) => ({ ...a.register(c, RP), publicKey: generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }), 'not a P-256 key'],
  ])('refuses %s', (_what, build, message) => {
    const challenge = randomBytes(32);
    expect(() => verifyRegistration(build(softwareAuthenticator(), challenge), challenge, RP)).toThrow(new RegExp(message.replace(/[()]/g, '\\$&')));
  });
});

describe('verifyAssertion', () => {
  it('accepts the registered passkey\'s assertion over the challenge, with its new sign count', () => {
    const { authenticator, credential } = registered();
    const challenge = randomBytes(32);
    const response = authenticator.assert(challenge, RP);
    expect(verifyAssertion(response, challenge, RP, [credential])).toEqual({ ...credential, signCount: 1 });
  });

  it('refuses an assertion over another challenge (another request\'s)', () => {
    const { authenticator, credential } = registered();
    expect(() => verifyAssertion(authenticator.assert(randomBytes(32), RP), randomBytes(32), RP, [credential])).toThrow('answers another challenge');
  });

  it('refuses a passkey that is not registered', () => {
    const { credential } = registered();
    const other = softwareAuthenticator();
    const challenge = randomBytes(32);
    expect(() => verifyAssertion(other.assert(challenge, RP), challenge, RP, [credential])).toThrow('not one registered');
  });

  it('refuses a signature made by another key under the registered id', () => {
    const { authenticator, credential } = registered();
    const impostor = softwareAuthenticator();
    const challenge = randomBytes(32);
    const forged = { ...impostor.assert(challenge, RP), id: authenticator.id };
    expect(() => verifyAssertion(forged, challenge, RP, [credential])).toThrow('signature does not verify');
  });

  it('refuses client data changed after signing', () => {
    const { authenticator, credential } = registered();
    const challenge = randomBytes(32);
    const response = authenticator.assert(challenge, RP);
    const client = JSON.parse(Buffer.from(response.clientDataJSON, 'base64url').toString('utf8'));
    const changed = { ...response, clientDataJSON: Buffer.from(JSON.stringify({ ...client, crossOrigin: false, extra: 1 })).toString('base64url') };
    expect(() => verifyAssertion(changed, challenge, RP, [credential])).toThrow('signature does not verify');
  });

  it('refuses an assertion without user verification, or from another origin', () => {
    const { authenticator, credential } = registered();
    const challenge = randomBytes(32);
    expect(() => verifyAssertion(authenticator.assert(challenge, RP, { flags: 0x01 }), challenge, RP, [credential])).toThrow('did not verify the person');
    expect(() => verifyAssertion(authenticator.assert(challenge, RP, { origin: 'http://localhost:1234' }), challenge, RP, [credential])).toThrow('comes from http://localhost:1234');
  });

  it('refuses a sign count that does not rise', () => {
    const { authenticator, credential } = registered();
    const first = randomBytes(32);
    const after = verifyAssertion(authenticator.assert(first, RP), first, RP, [credential]);
    authenticator.signCount = after.signCount;
    const second = randomBytes(32);
    expect(() => verifyAssertion(authenticator.assert(second, RP), second, RP, [after])).toThrow(WebAuthnError);
    expect(() => verifyAssertion(authenticator.assert(second, RP), second, RP, [after])).not.toThrow();
  });

  it('accepts an authenticator that keeps no sign count (0 each time)', () => {
    const { authenticator, credential } = registered();
    authenticator.signCount = 0;
    const challenge = randomBytes(32);
    const response = authenticator.assert(challenge, RP);
    expect(verifyAssertion(response, challenge, RP, [credential]).signCount).toBe(0);
  });
});
