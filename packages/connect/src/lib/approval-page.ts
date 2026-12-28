// The pages mn serve shows a person in their browser at http://localhost:<port>:
// one request to approve with a passkey (or refuse), and a passkey to register.
// Self-contained: no outside resource, a script only by nonce, never framed.

import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

/** The headers every page goes out with: its script by nonce only, no frame, no outside fetch. */
export function pageHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}

export const newNonce = (): string => randomBytes(16).toString('base64');

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** JSON for a <script type="application/json"> block: no `<` that could close it. */
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');

const STYLE = `
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; color: #111; }
  h1 { font-size: 1.3rem; } dt { font-weight: 600; margin-top: .6rem; } dd { margin: 0; white-space: pre-wrap; word-break: break-word; }
  .tool { font-family: ui-monospace, Menlo, monospace; } .warn { color: #8a5a00; }
  button { font-size: 1rem; padding: .6rem 1.4rem; margin: 1.2rem .6rem 0 0; border-radius: .4rem; border: 1px solid #555; cursor: pointer; }
  button.approve { background: #111; color: #fff; } button:disabled { opacity: .5; cursor: default; }
  #result { margin-top: 1.2rem; font-weight: 600; }`;

// Shared by both pages: base64url to bytes and back.
const CODEC = `
  const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const text = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const say = (message) => { document.getElementById('result').textContent = message; };
  const post = async (path, body) => {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error || ('HTTP ' + response.status));
    return answer;
  };`;

function page(nonce: string, title: string, body: string, data: unknown, script: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body>
${body}
<p id="result" role="status"></p>
<script type="application/json" id="data">${scriptJson(data)}</script>
<script nonce="${nonce}">${CODEC}
  const data = JSON.parse(document.getElementById('data').textContent);
${script}
</script></body></html>`;
}

/** What an approval page shows of one request. */
export interface ApprovalPageRequest {
  readonly tool: string;
  readonly network: string;
  readonly wallet?: string;
  readonly description: string;
}

/**
 * The page for one pending request. With `credentials` (the registered
 * passkeys' ids), Approve asks the browser for an assertion over `challenge`
 * with user verification; without, Approve posts as it is (undeployed only).
 */
export function approvalPage(nonce: string, request: ApprovalPageRequest, challenge: string, credentials: readonly string[]): string {
  const rows = [
    ['Tool', `<span class="tool">${escapeHtml(request.tool)}</span>`],
    ['Network', escapeHtml(request.network)],
    ...(request.wallet === undefined ? [] : [['Wallet', escapeHtml(request.wallet)]]),
    ['What it does', escapeHtml(request.description)],
  ];
  const body = `<h1>An agent asks mn serve to run a write</h1>
<dl>${rows.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join('')}</dl>
${credentials.length === 0 ? '<p class="warn">No passkey is registered: on undeployed, this page approves with a click. Register one with <code>mn serve passkey add</code>.</p>' : '<p>Approving asks for your passkey (Touch ID, Windows Hello or a security key).</p>'}
<button class="approve" id="approve">Approve</button><button id="refuse">Refuse</button>`;
  const script = `
  const buttons = () => document.querySelectorAll('button');
  const done = (message) => { buttons().forEach((b) => { b.disabled = true; }); say(message); };
  document.getElementById('approve').addEventListener('click', async () => {
    try {
      let body = {};
      if (data.credentials.length > 0) {
        const credential = await navigator.credentials.get({ publicKey: {
          challenge: bytes(data.challenge), rpId: 'localhost', userVerification: 'required', timeout: 120000,
          allowCredentials: data.credentials.map((id) => ({ type: 'public-key', id: bytes(id) })),
        } });
        const r = credential.response;
        body = { assertion: { id: credential.id, clientDataJSON: text(r.clientDataJSON), authenticatorData: text(r.authenticatorData), signature: text(r.signature) } };
      }
      await post(location.pathname, body);
      done('Approved. mn serve runs it now; you can close this page.');
    } catch (error) { say('Not approved: ' + error.message); }
  });
  document.getElementById('refuse').addEventListener('click', async () => {
    try { await post(location.pathname.replace('/approve/', '/refuse/'), {}); done('Refused. Nothing runs.'); }
    catch (error) { say('Could not refuse: ' + error.message); }
  });`;
  return page(nonce, `Approve ${request.tool}`, body, { challenge, credentials }, script);
}

/** The page that registers a passkey for approvals: `challenge` and the user handle to create it with, `existing` ids not to make again. */
export function registrationPage(nonce: string, challenge: string, userHandle: string, existing: readonly string[]): string {
  const body = `<h1>Register a passkey for mn serve</h1>
<p>mn serve will ask for this passkey (Touch ID, Windows Hello or a security key) before it runs an agent's write you approve on its page.</p>
<button class="approve" id="register">Register a passkey</button>`;
  const script = `
  document.getElementById('register').addEventListener('click', async () => {
    try {
      const credential = await navigator.credentials.create({ publicKey: {
        rp: { id: 'localhost', name: 'mn serve' },
        user: { id: bytes(data.userHandle), name: 'mn serve', displayName: 'mn serve approvals' },
        challenge: bytes(data.challenge),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
        excludeCredentials: data.existing.map((id) => ({ type: 'public-key', id: bytes(id) })),
        attestation: 'none', timeout: 120000,
      } });
      const r = credential.response;
      await post(location.pathname, { id: credential.id, clientDataJSON: text(r.clientDataJSON), authenticatorData: text(r.getAuthenticatorData()), publicKey: text(r.getPublicKey()), publicKeyAlgorithm: r.getPublicKeyAlgorithm() });
      document.getElementById('register').disabled = true;
      say('Registered. You can close this page; mn serve passkey add has finished.');
    } catch (error) { say('Not registered: ' + error.message); }
  });`;
  return page(nonce, 'Register a passkey for mn serve', body, { challenge, userHandle, existing }, script);
}

/** Sends `status` with a JSON body. */
export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}
