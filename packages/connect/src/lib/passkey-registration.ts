// Registering a passkey for mn serve's approval page (mn serve passkey add):
// a page on http://localhost:<free port>/passkey/<one-time token> runs the
// browser's WebAuthn registration with user verification required, and the
// passkey it gives is kept sealed under mn's passphrase. Run only by someone
// who has the passphrase: that, not the authenticator's maker, is what makes a
// registered passkey trusted.

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CancelledError } from '@kuiralabs/midnight-cli-core';
import { newNonce, pageHeaders, registrationPage, sendJson } from './approval-page.ts';
import { guardLocalPage, PAGE_RP_ID, pageOrigin, readJsonBody } from './page-approver.ts';
import { readPasskeys, writePasskeys, type RegisteredPasskey } from './passkeys.ts';
import { toBase64Url, verifyRegistration, WebAuthnError, type RegistrationResponse } from './webauthn.ts';

/** How long the registration page waits for the person. */
export const REGISTRATION_TIMEOUT_MS = 5 * 60_000;

export interface PasskeyRegistrationOptions {
  readonly root: string;
  readonly passphrase: string;
  /** What to call it in `mn serve passkey list`. */
  readonly name: string;
  /** Told the page's URL once it listens (print it, open a browser at it). */
  readonly onUrl: (url: string) => void;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Serves the registration page until a passkey is registered on it; resolves with that passkey, as kept. */
export async function registerPasskey(options: PasskeyRegistrationOptions): Promise<RegisteredPasskey> {
  const { root, passphrase, name, signal } = options;
  if (signal?.aborted) throw new CancelledError();
  const token = randomBytes(16).toString('base64url');
  const challenge = randomBytes(32);
  const userHandle = randomBytes(16);
  let port = 0;
  let finish: ((passkey: RegisteredPasskey) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  const done = new Promise<RegisteredPasskey>((resolve, reject) => { finish = resolve; fail = reject; });

  const server = createServer((request, response) => {
    if (request.url !== `/passkey/${token}`) { sendJson(response, 404, { error: 'not found' }); return; }
    if (!guardLocalPage(request, response, port)) return;
    if (request.method === 'GET') {
      const nonce = newNonce();
      response.writeHead(200, pageHeaders(nonce));
      response.end(registrationPage(nonce, toBase64Url(challenge), toBase64Url(userHandle), readPasskeys(root, passphrase).map((p) => p.id)));
      return;
    }
    if (request.method !== 'POST') { sendJson(response, 405, { error: 'not allowed' }); return; }
    readJsonBody(request).then((body) => {
      let credential;
      try {
        credential = verifyRegistration(body as unknown as RegistrationResponse, challenge, { rpId: PAGE_RP_ID, origin: pageOrigin(port) });
      } catch (error) {
        if (!(error instanceof WebAuthnError)) throw error;
        sendJson(response, 400, { error: error.message });
        return;
      }
      const kept = readPasskeys(root, passphrase);
      if (kept.some((p) => p.id === credential.id)) { sendJson(response, 409, { error: 'this passkey is registered already' }); return; }
      const passkey: RegisteredPasskey = { ...credential, name, addedAt: new Date().toISOString() };
      writePasskeys(root, passphrase, [...kept, passkey]);
      sendJson(response, 200, { registered: true });
      finish?.(passkey);
    }).catch((error: unknown) => {
      if (!response.headersSent) sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  port = (server.address() as AddressInfo).port;

  const onAbort = (): void => fail?.(new CancelledError());
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => fail?.(new Error(`No passkey was registered in ${Math.round((options.timeoutMs ?? REGISTRATION_TIMEOUT_MS) / 60_000)} minutes.`)), options.timeoutMs ?? REGISTRATION_TIMEOUT_MS);
  try {
    options.onUrl(`${pageOrigin(port)}/passkey/${token}`);
    return await done;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    // The page's last answer must reach it: idle connections close now, a busy one gets a second.
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 1000).unref();
    await closed;
  }
}
