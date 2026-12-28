// The MCP server's side of mn_runTool: a tool call sent to the signer (an mn
// serve on 127.0.0.1) over WebSocket as a process on this machine (no Origin),
// its progress passed on, the connection closed when the call is cancelled.

import { WebSocket } from 'ws';
import { CancelledError, DEFAULT_SERVE_PORT } from '@kuiralabs/midnight-cli-core';
import { APPROVAL_PAGE_METHOD, RUN_TOOL_METHOD, TOOL_PROGRESS_METHOD } from './tool-rpc.ts';

/** JSON-RPC's code for a method the server doesn't have. */
const METHOD_NOT_FOUND = -32601;

/** An mn serve older than mn_runTool: it doesn't have the method, or wants the DApp connector's handshake first. */
const runsNoTools = (error: NonNullable<RpcAnswer['error']>): boolean => error.code === METHOD_NOT_FOUND || error.data?.code === 'Disconnected';

/** No mn serve that runs tools answers on the signer's port. */
export class SignerNotRunningError extends Error {
  readonly code = 'SIGNER_NOT_RUNNING';

  constructor(port: number, reason: string) {
    super(`No signer on port ${port}: ${reason}. mn's tools run in mn serve, which holds the unlocked wallet and asks its owner to approve each write: ask the user to start \`mn serve\` at a terminal${port === DEFAULT_SERVE_PORT ? '' : ` (with --port ${port})`}, then call again.`);
    this.name = 'SignerNotRunningError';
    Object.setPrototypeOf(this, SignerNotRunningError.prototype);
  }
}

/** The signer refused or failed the call: its message, and mn's code for it when it gave one. */
export class SignerCallError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
    this.name = 'SignerCallError';
    Object.setPrototypeOf(this, SignerCallError.prototype);
  }
}

/** A call's cancellation and progress. */
export interface SignerCallOptions {
  /** Cancels the call: the connection is closed, which stops the tool in the signer. */
  readonly signal?: AbortSignal;
  /** Each message the tool's spinners say while it runs in the signer. */
  readonly onProgress?: (message: string) => void;
  /** The page the call waits on for the owner's approval (mn serve --approver page), told before the wait. */
  readonly onApprovalPage?: (url: string) => void;
}

/** What an answer from the signer holds. */
interface RpcAnswer {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: { readonly requestId?: unknown; readonly message?: unknown; readonly url?: unknown };
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown; readonly data?: { readonly code?: unknown; readonly mnCode?: unknown } };
}

/**
 * Runs the tool `name` with `params` in the signer on 127.0.0.1:`port`, and
 * returns its JSON result. Throws SignerNotRunningError when nothing there
 * runs tools, SignerCallError with the signer's code when it refused or the
 * tool failed, and CancelledError when `options.signal` aborted.
 */
export function runToolOnSigner(port: number, name: string, params: Readonly<Record<string, unknown>>, options: SignerCallOptions = {}): Promise<Record<string, unknown>> {
  const { signal, onProgress, onApprovalPage } = options;
  if (signal?.aborted === true) return Promise.reject(new CancelledError());
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let opened = false;
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      outcome();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    };
    const cancel = (): void => finish(() => reject(new CancelledError()));
    signal?.addEventListener('abort', cancel, { once: true });

    ws.on('open', () => {
      opened = true;
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: RUN_TOOL_METHOD, params: { name, params } }));
    });
    ws.on('message', (raw: Buffer) => {
      let answer: RpcAnswer;
      try {
        answer = JSON.parse(raw.toString('utf8')) as RpcAnswer;
      } catch {
        return;
      }
      if (answer.method === TOOL_PROGRESS_METHOD) {
        if (answer.params?.requestId === 1 && typeof answer.params.message === 'string') onProgress?.(answer.params.message);
        return;
      }
      if (answer.method === APPROVAL_PAGE_METHOD) {
        if (answer.params?.requestId === 1 && typeof answer.params.url === 'string') onApprovalPage?.(answer.params.url);
        return;
      }
      if (answer.id !== 1) return;
      const { error } = answer;
      if (error !== undefined) {
        if (runsNoTools(error)) {
          finish(() => reject(new SignerNotRunningError(port, 'the mn serve there runs no tools (an mn older than this one)')));
          return;
        }
        const code = typeof error.data?.mnCode === 'string' ? error.data.mnCode : undefined;
        finish(() => reject(new SignerCallError(typeof error.message === 'string' ? error.message : 'mn serve refused the call', code)));
        return;
      }
      finish(() => resolve((answer.result ?? {}) as Record<string, unknown>));
    });
    ws.on('error', (err: Error) => {
      if (!opened) finish(() => reject(new SignerNotRunningError(port, `nothing that runs mn's tools answers there (${err.message})`)));
    });
    ws.on('close', () => {
      finish(() => reject(opened
        ? new Error(`mn serve on port ${port} closed the connection before the tool's result came`)
        : new SignerNotRunningError(port, 'the connection was closed before it opened')));
    });
  });
}
