// mn serve as the signer: mn_runTool runs a tool of the installed registry in
// serve's process for a process on this machine, asks the owner at serve's
// terminal before a write, sends the tool's progress as mn_progress, and
// stops the tool when the connection closes; and the MCP server's client of
// it (runToolOnSigner). The signer is the one helpers/signer.ts starts: the
// shell's tool runner behind connect's handler, approver and server, on a
// temporary home. Nothing reaches a chain.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { CancelledError } from '@kuiralabs/midnight-cli-core';
import { runToolOnSigner, SignerCallError, SignerNotRunningError } from '@kuiralabs/midnight-connect';
import { runCli } from '../../test-support/run-cli.ts';
import { closedPort } from '../../test-support/closed-port.ts';
import { startRefusingEndpoint, startSilentNetwork } from '../../test-support/stand-in-indexer.ts';
import { rcKeys } from '../../test-support/rc-engine.ts';
import { startSigner, terminalAnswering, type TestSigner } from './helpers/signer.ts';

const PASSPHRASE = 'correct horse battery staple';
const ORIGIN = 'http://localhost:5173';

let home: string;
const signers: TestSigner[] = [];

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mn-signer-home-')));
  const env = { MN_PASSPHRASE: PASSPHRASE };
  for (const name of ['alice', 'bob', 'carol', 'dave']) expect((await runCli(home, ['wallet', 'generate', name, '--json'], { env })).status).toBe(0);
  expect((await runCli(home, ['wallet', 'use', 'alice'], { env })).status).toBe(0);
}, 120_000);

afterEach(async () => {
  await Promise.all(signers.splice(0).map((signer) => signer.close()));
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** A signer on the test's home, its terminal `prompter`; closed after the test. */
async function signer(prompter: ReturnType<typeof terminalAnswering> | null = null): Promise<TestSigner> {
  const started = await startSigner({ home, env: { MN_PASSPHRASE: PASSPHRASE }, prompter, allowedOrigins: [ORIGIN] });
  signers.push(started);
  return started;
}

interface Answer { id?: number; result?: unknown; error?: { code: number; message: string; data?: { mnCode?: string; code?: string } }; method?: string; params?: Record<string, unknown> }

/** A raw WebSocket client of the signer: every message it got, and a call that resolves to the answer to it. */
async function client(port: number, origin?: string): Promise<{ messages: Answer[]; call(method: string, params: Record<string, unknown>): Promise<Answer>; ws: WebSocket }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin === undefined ? {} : { origin });
  const messages: Answer[] = [];
  ws.on('message', (raw: Buffer) => { messages.push(JSON.parse(raw.toString('utf8')) as Answer); });
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  let id = 0;
  return {
    messages,
    ws,
    async call(method, params) {
      const sent = ++id;
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: sent, method, params }));
      await expect.poll(() => messages.some((m) => m.id === sent), { timeout: 60_000 }).toBe(true);
      return messages.find((m) => m.id === sent)!;
    },
  };
}

const walletFile = (name: string) => path.join(home, '.midnight', 'wallets', `${name}.json`);

describe('mn_runTool', () => {
  it('runs a read tool for a local process without the connect handshake, asking nobody', async () => {
    const prompter = terminalAnswering('a');
    const { port } = await signer(prompter);
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_list', params: {} });
    expect(answer.error).toBeUndefined();
    expect(answer.result).toMatchObject({ wallets: expect.arrayContaining([expect.objectContaining({ name: 'alice' })]) });
    expect(prompter.questions).toEqual([]);
    local.ws.close();
  });

  it('is refused to a browser page, though its origin may use the DApp connector', async () => {
    const prompter = terminalAnswering('a');
    const { port } = await signer(prompter);
    const page = await client(port, ORIGIN);
    const answer = await page.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'dave' } });
    expect(answer.error).toMatchObject({ code: -32001, message: expect.stringContaining(`never a browser page (this one is from ${ORIGIN})`), data: { code: 'PermissionRejected' } });
    expect(prompter.questions).toEqual([]);
    expect(fs.existsSync(walletFile('dave'))).toBe(true);
    page.ws.close();
  });

  it('runs a write once the owner approves it at the terminal, which showed the tool, its network and what it does', async () => {
    const prompter = terminalAnswering('a');
    const { port } = await signer(prompter);
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'dave' } });
    expect(answer.error).toBeUndefined();
    expect(answer.result).toMatchObject({ wallet: 'dave', removed: true });
    expect(fs.existsSync(walletFile('dave'))).toBe(false);
    expect(prompter.questions).toHaveLength(1);
    // As the box shows it, wrapped: its words, one space apart.
    const asked = prompter.questions[0]!.replace(/[║╔╗╚╝═]/g, ' ').replace(/\s+/g, ' ');
    expect(asked).toContain('Request from an agent (MCP tool)');
    expect(asked).toContain('midnight_wallet_remove');
    expect(asked).toContain('undeployed');
    expect(asked).toContain('Remove wallet dave: its file, and the seed in it, is deleted from this machine');
    local.ws.close();
  });

  it('names the wallet a write acts as at the terminal', async () => {
    const prompter = terminalAnswering('r');
    const { port } = await signer(prompter);
    const local = await client(port);
    await local.call('mn_runTool', { name: 'midnight_transfer', params: { to: 'bob', amount: '1', network: 'undeployed', node: 'ws://127.0.0.1:1', 'indexer-ws': 'ws://127.0.0.1:1/api/v4/graphql/ws', 'proof-server': 'http://127.0.0.1:1' } });
    expect(prompter.questions[0]).toMatch(/Wallet:\S*\s+alice/);
    expect(prompter.questions[0]).toContain('Send 1 NIGHT from alice to bob on undeployed');
    local.ws.close();
  });

  it('refuses a write the owner refuses as APPROVAL_REFUSED, and nothing runs', async () => {
    const prompter = terminalAnswering('r');
    const { port } = await signer(prompter);
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'carol' } });
    expect(answer.error).toMatchObject({ code: -32000, message: expect.stringContaining("midnight_wallet_remove was refused at mn serve's terminal"), data: { code: 'Rejected', mnCode: 'APPROVAL_REFUSED' } });
    expect(fs.existsSync(walletFile('carol'))).toBe(true);
    local.ws.close();
  });

  it('refuses a write as APPROVAL_UNAVAILABLE when serve has no terminal, and nothing runs', async () => {
    const { port } = await signer(null);
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'carol' } });
    expect(answer.error).toMatchObject({ code: -32001, message: expect.stringContaining('run mn serve at a terminal'), data: { code: 'PermissionRejected', mnCode: 'APPROVAL_UNAVAILABLE' } });
    expect(fs.existsSync(walletFile('carol'))).toBe(true);
    local.ws.close();
  });

  it('refuses what the tool would refuse before the owner is asked, with its code', async () => {
    const prompter = terminalAnswering('a');
    const { port } = await signer(prompter);
    const local = await client(port);
    const unknownParam = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'carol', yes: true } });
    expect(unknownParam.error).toMatchObject({ message: 'Unknown parameter for midnight_wallet_remove: yes\nIts parameters: name', data: { mnCode: 'INVALID_ARGS' } });
    const active = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'alice' } });
    expect(active.error).toMatchObject({ message: expect.stringContaining('Cannot remove the active wallet "alice"'), data: { mnCode: 'INVALID_ARGS' } });
    const unknownTool = await local.call('mn_runTool', { name: 'midnight_nope' });
    expect(unknownTool.error).toMatchObject({ message: 'Unknown tool: midnight_nope', data: { mnCode: 'INVALID_ARGS' } });
    const noName = await local.call('mn_runTool', { params: {} });
    expect(noName.error).toMatchObject({ code: -32602, data: { mnCode: 'INVALID_ARGS' } });
    expect(prompter.questions).toEqual([]);
    local.ws.close();
  });

  it('sends what the tool says while it runs as mn_progress, before its answer, which carries the tool\'s code', async () => {
    const refusing = await startRefusingEndpoint();
    try {
      const { port } = await signer();
      const local = await client(port);
      const address = rcKeys.unshieldedAddress(Buffer.from('a1'.repeat(32), 'hex'), 'undeployed');
      const answer = await local.call('mn_runTool', { name: 'midnight_balance', params: { address, 'indexer-ws': `ws://127.0.0.1:${refusing.port}/api/v4/graphql/ws` } });
      expect(answer.error).toMatchObject({ data: { mnCode: 'NETWORK_ERROR' } });
      const progress = local.messages.filter((m) => m.method === 'mn_progress');
      expect(progress[0]).toMatchObject({ params: { requestId: 1, message: 'Checking balance on undeployed...' } });
      expect(local.messages.findIndex((m) => m.method === 'mn_progress')).toBeLessThan(local.messages.findIndex((m) => m.id === 1));
      local.ws.close();
    } finally {
      await refusing.close();
    }
  });

  it('stops the tool when the connection closes', async () => {
    const network = await startSilentNetwork();
    try {
      const { port } = await signer();
      const local = await client(port);
      const address = rcKeys.unshieldedAddress(Buffer.from('a2'.repeat(32), 'hex'), 'undeployed');
      local.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'mn_runTool', params: { name: 'midnight_balance', params: { address, network: 'undeployed', 'indexer-ws': network.indexerWS } } }));
      // The read is under way: it has connected to the indexer, which never answers.
      await expect.poll(() => network.opened.length, { timeout: 30_000 }).toBeGreaterThan(0);
      local.ws.close();
      // Its read of the indexer stops with it, well before the read's own timeout.
      await expect.poll(() => network.open(), { timeout: 10_000 }).toBe(0);
    } finally {
      await network.close();
    }
  });
});

describe('runToolOnSigner (the MCP server\'s client)', () => {
  it('returns the tool\'s result', async () => {
    const { port } = await signer();
    expect(await runToolOnSigner(port, 'midnight_wallet_list', {})).toMatchObject({ wallets: expect.arrayContaining([expect.objectContaining({ name: 'bob' })]) });
  });

  it('passes on what the tool says while it runs, and its failure with its code', async () => {
    const refusing = await startRefusingEndpoint();
    try {
      const { port } = await signer();
      const progress: string[] = [];
      const address = rcKeys.unshieldedAddress(Buffer.from('a4'.repeat(32), 'hex'), 'undeployed');
      const failed = await runToolOnSigner(port, 'midnight_balance', { address, 'indexer-ws': `ws://127.0.0.1:${refusing.port}/api/v4/graphql/ws` }, { onProgress: (message) => progress.push(message) })
        .catch((err: unknown) => err);
      expect(progress[0]).toBe('Checking balance on undeployed...');
      expect(failed).toBeInstanceOf(SignerCallError);
      expect(failed).toMatchObject({ code: 'NETWORK_ERROR' });
    } finally {
      await refusing.close();
    }
  });

  it('throws the signer\'s refusal with its code', async () => {
    const { port } = await signer(null);
    const refused = await runToolOnSigner(port, 'midnight_wallet_remove', { name: 'carol' }).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(SignerCallError);
    expect(refused).toMatchObject({ code: 'APPROVAL_UNAVAILABLE' });
  });

  it('throws SIGNER_NOT_RUNNING when nothing listens on the port, saying to start mn serve with that port', async () => {
    const port = await closedPort();
    const refused = await runToolOnSigner(port, 'midnight_wallet_list', {}).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(SignerNotRunningError);
    expect(refused).toMatchObject({ code: 'SIGNER_NOT_RUNNING', message: expect.stringContaining(`start \`mn serve\` at a terminal (with --port ${port})`) });
  });

  it('throws SIGNER_NOT_RUNNING for a server there that runs no tools (an older mn serve)', async () => {
    const { createRpcServer } = await import('@kuiralabs/midnight-connect');
    const { testHost } = await import('../../test-support/test-host.ts');
    const older = createRpcServer({ host: testHost(), port: 0, handlers: {} });
    await older.ready;
    try {
      const port = (older.wss.address() as { port: number }).port;
      const refused = await runToolOnSigner(port, 'midnight_wallet_list', {}).catch((err: unknown) => err);
      expect(refused).toMatchObject({ code: 'SIGNER_NOT_RUNNING', message: expect.stringContaining('runs no tools') });
    } finally {
      await older.close();
    }
  });

  it('closes the connection when the call is cancelled, which stops the tool in the signer', async () => {
    const network = await startSilentNetwork();
    try {
      const { port } = await signer();
      const cancel = new AbortController();
      const address = rcKeys.unshieldedAddress(Buffer.from('a3'.repeat(32), 'hex'), 'undeployed');
      const running = runToolOnSigner(port, 'midnight_balance', { address, network: 'undeployed', 'indexer-ws': network.indexerWS }, { signal: cancel.signal });
      await expect.poll(() => network.opened.length, { timeout: 30_000 }).toBeGreaterThan(0);
      cancel.abort();
      await expect(running).rejects.toBeInstanceOf(CancelledError);
      await expect.poll(() => network.open(), { timeout: 10_000 }).toBe(0);
    } finally {
      await network.close();
    }
  });
});
