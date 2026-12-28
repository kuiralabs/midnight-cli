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
import { commandToolApprover, localToolApprover, pageToolApprover, runToolOnSigner, SignerCallError, SignerNotRunningError, terminalToolApprover, verifyRegistration, writePasskeys } from '@kuiralabs/midnight-connect';
import { softwareAuthenticator } from '../../test-support/software-authenticator.ts';
import { browse, pageData } from '../../test-support/local-page.ts';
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
  for (const name of ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'gina']) expect((await runCli(home, ['wallet', 'generate', name, '--json'], { env })).status).toBe(0);
  expect((await runCli(home, ['wallet', 'use', 'alice'], { env })).status).toBe(0);
}, 120_000);

afterEach(async () => {
  await Promise.all(signers.splice(0).map((signer) => signer.close()));
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** A signer on the test's home, its terminal `prompter`; closed after the test. */
async function signer(prompter: ReturnType<typeof terminalAnswering> | null = null, approver?: Parameters<typeof startSigner>[0]['approver']): Promise<TestSigner> {
  const started = await startSigner({ home, env: { MN_PASSPHRASE: PASSPHRASE }, prompter, allowedOrigins: [ORIGIN], ...(approver === undefined ? {} : { approver }) });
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

describe('mn_runTool with an approve command (--approve-command)', () => {
  const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mn-approver-'));

  it('runs a write once the command exits 0, having read the request as JSON on its standard input: the tool, its network and what it does, nothing secret', async () => {
    const dir = scratch();
    const seen = path.join(dir, 'request.json');
    const { port } = await signer(null, () => commandToolApprover(`cat > '${seen}'`));
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'erin' } });
    expect(answer.error).toBeUndefined();
    expect(answer.result).toMatchObject({ wallet: 'erin', removed: true });
    expect(fs.existsSync(walletFile('erin'))).toBe(false);
    const raw = fs.readFileSync(seen, 'utf8');
    expect(raw.endsWith('}\n')).toBe(true);
    const request = JSON.parse(raw) as Record<string, unknown>;
    expect(request).toEqual({ tool: 'midnight_wallet_remove', network: 'undeployed', description: expect.stringContaining('Remove wallet erin') });
    expect(raw).not.toContain(PASSPHRASE);
    local.ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names the wallet a write acts as', async () => {
    const dir = scratch();
    const seen = path.join(dir, 'request.json');
    const { port } = await signer(null, () => commandToolApprover(`cat > '${seen}'; exit 1`));
    const local = await client(port);
    await local.call('mn_runTool', { name: 'midnight_transfer', params: { to: 'bob', amount: '1', network: 'undeployed', node: 'ws://127.0.0.1:1', 'indexer-ws': 'ws://127.0.0.1:1/api/v4/graphql/ws', 'proof-server': 'http://127.0.0.1:1' } });
    expect(JSON.parse(fs.readFileSync(seen, 'utf8'))).toEqual({ tool: 'midnight_transfer', network: 'undeployed', wallet: 'alice', description: expect.stringContaining('Send 1 NIGHT from alice to bob on undeployed') });
    local.ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a write the command refuses as APPROVAL_REFUSED, with its exit status and last line of standard error, and nothing runs', async () => {
    const { port } = await signer(null, () => commandToolApprover('echo checking >&2; echo "over budget" >&2; exit 3'));
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'carol' } });
    expect(answer.error).toMatchObject({ code: -32000, message: expect.stringContaining("midnight_wallet_remove was refused by mn serve's approve command (exit status 3: over budget)"), data: { code: 'Rejected', mnCode: 'APPROVAL_REFUSED' } });
    expect(fs.existsSync(walletFile('carol'))).toBe(true);
    local.ws.close();
  });

  it('refuses a write when the command does not exist, and nothing runs', async () => {
    const { port } = await signer(null, () => commandToolApprover('/nonexistent/mn-approver'));
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'carol' } });
    expect(answer.error).toMatchObject({ message: expect.stringContaining("refused by mn serve's approve command (exit status 127"), data: { mnCode: 'APPROVAL_REFUSED' } });
    expect(fs.existsSync(walletFile('carol'))).toBe(true);
    local.ws.close();
  });

  it('is not run for a read', async () => {
    const dir = scratch();
    const ran = path.join(dir, 'ran');
    const { port } = await signer(null, () => commandToolApprover(`touch '${ran}'; exit 1`));
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_list', params: {} });
    expect(answer.error).toBeUndefined();
    expect(fs.existsSync(ran)).toBe(false);
    local.ws.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is stopped when the caller goes away while it runs, and nothing runs', async () => {
    const dir = scratch();
    const pidFile = path.join(dir, 'pid');
    const { port } = await signer(null, () => commandToolApprover(`echo $$ > '${pidFile}'; exec sleep 60`));
    const local = await client(port);
    local.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'mn_runTool', params: { name: 'midnight_wallet_remove', params: { name: 'carol' } } }));
    await expect.poll(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', { timeout: 10_000 }).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    local.ws.close();
    await expect.poll(alive, { timeout: 5_000 }).toBe(false);
    expect(fs.existsSync(walletFile('carol'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('mn_runTool with --approve-local', () => {
  it('runs a write on undeployed without asking anyone', async () => {
    const prompter = terminalAnswering('r');
    const { port } = await signer(prompter, (host) => localToolApprover(terminalToolApprover(host)));
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_wallet_remove', params: { name: 'frank' } });
    expect(answer.error).toBeUndefined();
    expect(fs.existsSync(walletFile('frank'))).toBe(false);
    expect(prompter.questions).toEqual([]);
    local.ws.close();
  });

  it('still asks for a write on another network', async () => {
    const prompter = terminalAnswering('r');
    const { port } = await signer(prompter, (host) => localToolApprover(terminalToolApprover(host)));
    const local = await client(port);
    const answer = await local.call('mn_runTool', { name: 'midnight_transfer', params: { to: 'bob', amount: '1', network: 'preview', node: 'ws://127.0.0.1:1', 'indexer-ws': 'ws://127.0.0.1:1/api/v4/graphql/ws', 'proof-server': 'http://127.0.0.1:1' } });
    expect(prompter.questions).toHaveLength(1);
    expect(prompter.questions[0]).toContain('preview');
    expect(answer.error).toMatchObject({ data: { mnCode: 'APPROVAL_REFUSED' } });
    local.ws.close();
  });
});

describe('mn_runTool with the approval page (--approver page)', () => {
  /** A passkey registered under the test's home, as mn serve passkey add keeps one. */
  function registered(): ReturnType<typeof softwareAuthenticator> {
    const authenticator = softwareAuthenticator();
    const challenge = Buffer.alloc(32, 7);
    const credential = verifyRegistration(authenticator.register(challenge, { rpId: 'localhost', origin: 'http://localhost:1' }), challenge, { rpId: 'localhost', origin: 'http://localhost:1' });
    writePasskeys(path.join(home, '.midnight'), PASSPHRASE, [{ ...credential, name: 'test', addedAt: new Date().toISOString() }]);
    return authenticator;
  }
  const pageSigner = () => signer(null, (_host, port) => pageToolApprover({ root: path.join(home, '.midnight'), passphrase: PASSPHRASE, port }));

  it('tells the caller the page with mn_approval before it waits, and runs the write once the passkey approves it there', async () => {
    const authenticator = registered();
    try {
      const { port } = await pageSigner();
      const local = await client(port);
      local.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'mn_runTool', params: { name: 'midnight_wallet_remove', params: { name: 'gina' } } }));
      await expect.poll(() => local.messages.find((m) => m.method === 'mn_approval'), { timeout: 30_000 }).toBeDefined();
      const notice = local.messages.find((m) => m.method === 'mn_approval')!;
      expect(notice.params).toEqual({ requestId: 1, url: expect.stringMatching(new RegExp(`^http://localhost:${port}/approve/`)) });
      const url = notice.params!.url as string;
      const page = await browse(url);
      expect(page.text).toContain('Remove wallet gina');
      const assertion = authenticator.assert(Buffer.from(pageData(page.text).challenge, 'base64url'), { rpId: 'localhost', origin: `http://localhost:${port}` });
      expect((await browse(url, 'POST', { assertion })).status).toBe(200);
      await expect.poll(() => local.messages.some((m) => m.id === 1), { timeout: 60_000 }).toBe(true);
      expect(local.messages.find((m) => m.id === 1)).toMatchObject({ result: { wallet: 'gina', removed: true } });
      expect(fs.existsSync(walletFile('gina'))).toBe(false);
      local.ws.close();
    } finally {
      writePasskeys(path.join(home, '.midnight'), PASSPHRASE, []);
    }
  });

  it('refuses a write refused on the page as APPROVAL_REFUSED; runToolOnSigner told the page', async () => {
    registered();
    try {
      const { port } = await pageSigner();
      let url: string | undefined;
      const call = runToolOnSigner(port, 'midnight_wallet_remove', { name: 'carol' }, { onApprovalPage: (u) => { url = u; } }).catch((err: unknown) => err);
      await expect.poll(() => url, { timeout: 30_000 }).toBeDefined();
      expect((await browse(url!.replace('/approve/', '/refuse/'), 'POST', {})).status).toBe(200);
      const refused = await call;
      expect(refused).toBeInstanceOf(SignerCallError);
      expect(refused).toMatchObject({ code: 'APPROVAL_REFUSED', message: expect.stringContaining("midnight_wallet_remove was refused on mn serve's approval page") });
      expect(fs.existsSync(walletFile('carol'))).toBe(true);
    } finally {
      writePasskeys(path.join(home, '.midnight'), PASSPHRASE, []);
    }
  });

  it('with no passkey registered, refuses a write on preview as APPROVAL_UNAVAILABLE, naming mn serve passkey add', async () => {
    const { port } = await pageSigner();
    const refused = await runToolOnSigner(port, 'midnight_transfer', { to: 'bob', amount: '1', network: 'preview', node: 'ws://127.0.0.1:1', 'indexer-ws': 'ws://127.0.0.1:1/api/v4/graphql/ws', 'proof-server': 'http://127.0.0.1:1' }).catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: 'APPROVAL_UNAVAILABLE', message: expect.stringContaining('mn serve passkey add') });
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
