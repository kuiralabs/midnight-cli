// Who answers an agent's tool call at mn serve, the signer: the owner at serve's
// terminal, a command the owner named (a host's own approval system), or the
// owner's passkey on serve's page (page-approver.ts), and, with
// --approve-local, nobody for a write on the local network.

import { spawn } from 'node:child_process';
import type { Host, ToolApproval } from '@kuiralabs/midnight-cli-core';
import { promptApproval } from '@kuiralabs/midnight-cli-core/engine';

/** What the owner is asked about a tool call. */
export interface ToolApprovalRequest extends ToolApproval {
  readonly tool: string;
}

/** An approver's answer: approved, refused (with why, when it said), or nobody could be asked (and what to do). */
export type ToolApprovalAnswer =
  | { readonly answer: 'approve' }
  | { readonly answer: 'reject'; readonly reason?: string }
  | { readonly answer: 'unavailable'; readonly reason: string };

/** Who answers a tool call's approval. */
export interface ToolApprover {
  /** Where the owner answers, as a refusal names it: "at mn serve's terminal". */
  readonly where: string;
  /**
   * Asks about `request`; `signal` aborts when the caller goes away, and the
   * answer is then not used. An approver that asks on a page calls `onPage`
   * with its URL before it waits.
   */
  approve(request: ToolApprovalRequest, signal?: AbortSignal, onPage?: (url: string) => void): Promise<ToolApprovalAnswer>;
}

/** The network whose writes `localToolApprover` runs without asking: test value only. */
export const LOCAL_NETWORK = 'undeployed';

/** The approver at the host's terminal: the tool, its network and wallet, and what it does. No prompter (no terminal): unavailable. */
export function terminalToolApprover(host: Pick<Host, 'prompter' | 'notice'>): ToolApprover {
  return {
    where: "at mn serve's terminal",
    async approve(request) {
      const answer = await promptApproval({
        method: request.tool,
        network: request.network,
        details: [
          ...(request.wallet === undefined ? [] : [{ label: 'Wallet', value: request.wallet }]),
          { label: 'Request', value: request.description },
        ],
        agentTool: true,
      }, { prompter: host.prompter, notice: host.notice });
      if (answer === 'unavailable') return { answer, reason: 'mn serve has no terminal to ask at. Ask the user to run mn serve at a terminal.' };
      return { answer };
    },
  };
}

/** The request as an approve command reads it on its standard input: one JSON object and a newline. Never a secret. */
export function approvalRequestJson(request: ToolApprovalRequest): string {
  return JSON.stringify({
    tool: request.tool,
    network: request.network,
    ...(request.wallet === undefined ? {} : { wallet: request.wallet }),
    description: request.description,
  }) + '\n';
}

/** The most of a command's last error line a refusal carries. */
const REASON_MAX = 200;

/**
 * The approver that runs `command` (through the shell) once per request, the
 * request as JSON on its standard input: exit status 0 approves, anything else
 * refuses, with its last line of standard error as the reason. Its standard
 * output is ignored. A command that can't start refuses; one still running when
 * the caller goes away is stopped.
 */
export function commandToolApprover(command: string): ToolApprover {
  return {
    where: "by mn serve's approve command",
    approve: (request, signal) => new Promise((resolve) => {
      if (signal?.aborted) { resolve({ answer: 'reject', reason: 'cancelled' }); return; }
      const child = spawn(command, { shell: true, stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
      // A command that exits without reading its input closes the pipe: its exit status still answers.
      child.stdin.on('error', () => { /* EPIPE */ });
      child.stdin.end(approvalRequestJson(request));
      const onAbort = () => { child.kill(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.once('error', (error) => {
        signal?.removeEventListener('abort', onAbort);
        resolve({ answer: 'reject', reason: `the approve command could not start: ${error.message}` });
      });
      child.once('close', (code, killedBy) => {
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) { resolve({ answer: 'approve' }); return; }
        const lastLine = stderr.trim().split('\n').pop()?.trim().slice(0, REASON_MAX);
        const status = code === null ? `stopped by ${killedBy}` : `exit status ${code}`;
        resolve({ answer: 'reject', reason: lastLine ? `${status}: ${lastLine}` : status });
      });
    }),
  };
}

/** `inner`, except that a write on the local network runs without asking (--approve-local). */
export function localToolApprover(inner: ToolApprover): ToolApprover {
  return {
    where: inner.where,
    approve: (request, signal, onPage) => request.network === LOCAL_NETWORK ? Promise.resolve({ answer: 'approve' }) : inner.approve(request, signal, onPage),
  };
}
