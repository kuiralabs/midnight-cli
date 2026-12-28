// The approver that puts each agent's write on a page mn serve serves at
// http://localhost:<port>/approve/<id>, approved there with a registered
// passkey (WebAuthn, user verified) over that request's one-time challenge.
// A process on this machine can reach the page, but can't make the passkey's
// assertion without the person.

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { approvalPage, newNonce, pageHeaders, sendJson } from './approval-page.ts';
import { readPasskeys, writePasskeys, type RegisteredPasskey } from './passkeys.ts';
import { LOCAL_NETWORK, type ToolApprovalAnswer, type ToolApprovalRequest, type ToolApprover } from './tool-approvers.ts';
import { toBase64Url, verifyAssertion, WebAuthnError, type AssertionResponse, type RelyingParty } from './webauthn.ts';

/** The relying party of every page mn serve shows: WebAuthn takes a domain, never an IP address, and localhost is a secure context. */
export const PAGE_RP_ID = 'localhost';

/** The origin pages on `port` have: `http://localhost:<port>`. */
export const pageOrigin = (port: number): string => `http://${PAGE_RP_ID}:${port}`;

/** The most of a page's POST body read: an assertion is about 1 KB. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Refuses (and answers) a request not for this page's own host and origin:
 * a `Host` other than localhost:<port> (DNS rebinding), and a POST from
 * another origin (another page's form or fetch). True when it may go on.
 */
export function guardLocalPage(request: IncomingMessage, response: ServerResponse, port: number): boolean {
  if (request.headers.host !== `${PAGE_RP_ID}:${port}`) {
    sendJson(response, 421, { error: `open this page at ${pageOrigin(port)}` });
    return false;
  }
  if (request.method === 'POST' && request.headers.origin !== pageOrigin(port)) {
    sendJson(response, 403, { error: 'refused: not from this page' });
    return false;
  }
  return true;
}

/** A POST's JSON body, at most MAX_BODY_BYTES. */
export function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('the request is too large')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown;
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('not an object');
        resolve(body as Record<string, unknown>);
      } catch {
        reject(new Error('the request is not a JSON object'));
      }
    });
    request.on('error', reject);
  });
}

/** One request waiting on its page. */
interface Pending {
  readonly request: ToolApprovalRequest;
  readonly challenge: Buffer;
  readonly passkeys: readonly RegisteredPasskey[];
  /** Answers it once; later calls do nothing. */
  readonly settle: (answer: ToolApprovalAnswer) => void;
}

export interface PageApproverOptions {
  /** The state root the passkeys are kept under. */
  readonly root: string;
  /** mn's passphrase, which opens them. */
  readonly passphrase: string;
  /** The port mn serve listens on, which the pages are served from. */
  readonly port: number;
  /** Told each request's page as it is put up (serve prints it at its terminal). */
  readonly onPage?: (url: string, request: ToolApprovalRequest) => void;
}

export interface PageApprover extends ToolApprover {
  /** Serves the pages, for createRpcServer's httpHandler: true for a path it owns. */
  readonly httpHandler: (request: IncomingMessage, response: ServerResponse) => boolean;
  /** The pages waiting for an answer, by URL. */
  readonly pending: () => string[];
}

/** The challenge a request's approval signs: its terms, its page's id and a nonce, hashed. */
function challengeFor(request: ToolApprovalRequest, id: string, nonce: Buffer): Buffer {
  const terms = { tool: request.tool, network: request.network, wallet: request.wallet ?? null, description: request.description, id, nonce: nonce.toString('base64url') };
  return createHash('sha256').update(JSON.stringify(terms)).digest();
}

export function pageToolApprover(options: PageApproverOptions): PageApprover {
  const { root, passphrase, port } = options;
  const rp: RelyingParty = { rpId: PAGE_RP_ID, origin: pageOrigin(port) };
  const waiting = new Map<string, Pending>();
  const urlOf = (id: string): string => `${pageOrigin(port)}/approve/${id}`;

  async function answerApprove(id: string, pending: Pending, body: Record<string, unknown>, response: ServerResponse): Promise<void> {
    // The passkeys as kept now: one removed since the page went up no longer approves, and the latest sign count holds.
    const current = readPasskeys(root, passphrase);
    if (current.length === 0) {
      // Only on undeployed: approve() refused this request otherwise.
      waiting.delete(id);
      pending.settle({ answer: 'approve' });
      sendJson(response, 200, { approved: true });
      return;
    }
    const assertion = body.assertion as AssertionResponse | undefined;
    if (assertion === undefined || typeof assertion !== 'object' || assertion === null) {
      sendJson(response, 400, { error: 'approving needs your passkey' });
      return;
    }
    let used;
    try {
      used = verifyAssertion(assertion, pending.challenge, rp, current);
    } catch (error) {
      if (!(error instanceof WebAuthnError)) throw error;
      sendJson(response, 400, { error: error.message });
      return;
    }
    // Answered once: a second post of the same assertion finds no request.
    waiting.delete(id);
    writePasskeys(root, passphrase, current.map((p) => (p.id === used.id ? { ...p, signCount: used.signCount } : p)));
    pending.settle({ answer: 'approve' });
    sendJson(response, 200, { approved: true });
  }

  const httpHandler = (request: IncomingMessage, response: ServerResponse): boolean => {
    const match = /^\/(approve|refuse)\/([A-Za-z0-9_-]{22})$/.exec(request.url ?? '');
    if (match === null) return false;
    if (!guardLocalPage(request, response, port)) return true;
    const [, action, id] = match as unknown as [string, 'approve' | 'refuse', string];
    const pending = waiting.get(id);
    if (pending === undefined) {
      sendJson(response, 404, { error: 'this request was answered already, or its agent stopped waiting' });
      return true;
    }
    if (request.method === 'GET' && action === 'approve') {
      const nonce = newNonce();
      response.writeHead(200, pageHeaders(nonce));
      response.end(approvalPage(nonce, pending.request, toBase64Url(pending.challenge), pending.passkeys.map((p) => p.id)));
      return true;
    }
    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'not allowed' });
      return true;
    }
    readJsonBody(request).then(async (body) => {
      if (action === 'refuse') {
        waiting.delete(id);
        pending.settle({ answer: 'reject' });
        sendJson(response, 200, { refused: true });
        return;
      }
      await answerApprove(id, pending, body, response);
    }).catch((error: unknown) => {
      if (!response.headersSent) sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    });
    return true;
  };

  return {
    where: "on mn serve's approval page",
    httpHandler,
    pending: () => [...waiting.keys()].map(urlOf),
    approve(request, signal, onPage) {
      const passkeys = readPasskeys(root, passphrase);
      if (passkeys.length === 0 && request.network !== LOCAL_NETWORK) {
        return Promise.resolve({ answer: 'unavailable', reason: `no passkey is registered with mn serve, and its page approves a write on ${request.network} only with one. Ask the user to register one at a terminal: mn serve passkey add` });
      }
      if (signal?.aborted) return Promise.resolve({ answer: 'reject', reason: 'cancelled' });
      return new Promise<ToolApprovalAnswer>((resolve) => {
        const id = randomBytes(16).toString('base64url');
        let settled = false;
        const settle = (answer: ToolApprovalAnswer): void => {
          if (settled) return;
          settled = true;
          waiting.delete(id);
          signal?.removeEventListener('abort', onAbort);
          resolve(answer);
        };
        const onAbort = (): void => settle({ answer: 'reject', reason: 'cancelled' });
        signal?.addEventListener('abort', onAbort, { once: true });
        waiting.set(id, { request, challenge: challengeFor(request, id, randomBytes(32)), passkeys, settle });
        const url = urlOf(id);
        options.onPage?.(url, request);
        onPage?.(url);
      });
    },
  };
}
