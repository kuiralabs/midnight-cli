// A signer as mn serve runs one for the MCP server, in the test's process: the
// shell's tool runner over the installed registry, with a host of its own (the
// home and environment given, and the prompter given as its terminal), behind
// connect's mn_runTool handler and an approver (the terminal's by default), on connect's WebSocket
// server at a free port of 127.0.0.1. What serve adds around it (the wallet it
// syncs, the DApp connector's handlers) is left out, so no chain is needed.

import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ownServePayer, createRpcServer, terminalToolApprover, toolRpcHandlers, type PageApprover, type RpcServer, type ToolApprover } from '@kuiralabs/midnight-connect';
import { MIDNIGHT_DIR, type Prompter, settingsFromEnvironment } from '@kuiralabs/midnight-cli-core';
import { installedCommands } from '../../lib/installed-commands.ts';
import { createToolRunner } from '../../lib/mcp/tool-runner.ts';
import { testHost } from '../../../test-support/test-host.ts';

export interface TestSigner {
  readonly port: number;
  readonly server: RpcServer;
  close(): Promise<void>;
}

export interface TestSignerOptions {
  /** The home whose state root the tools use. */
  readonly home: string;
  /** Variables its settings are read from (MN_PASSPHRASE and the rest), over the test process's own. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Its terminal; null: none, so a write is refused as APPROVAL_UNAVAILABLE. */
  readonly prompter?: Prompter | null;
  /** Browser origins the server lets connect (for the DApp connector). */
  readonly allowedOrigins?: readonly string[];
  /** Its approver, given its host and the port it listens on; the terminal approver over `prompter` when left out. */
  readonly approver?: (host: Parameters<typeof terminalToolApprover>[0], port: number) => ToolApprover;
}

/** A prompter at a terminal that answers each question with the next of `answers` (the last one again once they run out), keeping the questions. */
export function terminalAnswering(...answers: string[]): Prompter & { readonly questions: string[] } {
  const questions: string[] = [];
  const next = (): string => answers[Math.min(questions.length - 1, answers.length - 1)]!;
  return {
    questions,
    isInteractive: () => true,
    ask: async (question) => { questions.push(question); return next(); },
    askSecret: async (question) => { questions.push(question); return next(); },
  };
}

export async function startSigner({ home, env = {}, prompter = null, allowedOrigins = [], approver = terminalToolApprover }: TestSignerOptions): Promise<TestSigner> {
  const host = testHost({
    settings: () => settingsFromEnvironment({ ...process.env, ...env }),
    paths: () => ({ stateRoot: join(home, MIDNIGHT_DIR), home }),
    prompter,
  });
  // The approver is made once the port is known (a page approver serves its pages there).
  let made: (ToolApprover & { httpHandler?: PageApprover['httpHandler'] }) | undefined;
  const late: ToolApprover = { get where() { return made!.where; }, approve: (request, signal, onPage) => made!.approve(request, signal, onPage) };
  const tools = toolRpcHandlers(createToolRunner(installedCommands, { host, payer: ownServePayer }), late);
  const server = createRpcServer({ host, port: 0, handlers: tools, beforeConnect: Object.keys(tools), allowedOrigins, httpHandler: (request, response) => made?.httpHandler?.(request, response) ?? false });
  await server.ready;
  const port = (server.wss.address() as AddressInfo).port;
  made = approver(host, port);
  return { port, server, close: () => server.close() };
}
