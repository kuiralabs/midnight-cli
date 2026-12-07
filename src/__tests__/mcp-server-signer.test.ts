// The MCP server holds no secret and approves nothing: every tool call goes to
// the signer (the mn serve on MN_SIGNER), and comes back with the signer's
// result or its refusal. Run through this checkout's MCP server as a real
// process, with a temporary home and no passphrase in its environment,
// against a signer this test runs (helpers/signer.ts) with no terminal, as an
// mn serve started without one: a read runs, a write is refused. Nothing
// reaches a chain.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runCli } from '../../test-support/run-cli.ts';
import { closedPort } from '../../test-support/closed-port.ts';
import { expectDeclaredToolResult } from './helpers/expect-declared.ts';
import { startSigner, type TestSigner } from './helpers/signer.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx');
const PASSPHRASE = 'correct horse battery staple';

let home: string;
let signer: TestSigner;
const clients: Client[] = [];

/** The MCP server's environment: the test's, with no passphrase source at all, the home given and MN_SIGNER at `port`. */
function serverEnv(port: number): Record<string, string> {
  const env = { ...process.env, HOME: home, NO_COLOR: '1', MN_SIGNER: String(port) } as Record<string, string>;
  delete env.MN_PASSPHRASE;
  delete env.MN_PASSPHRASE_FILE;
  delete env.MN_PASSPHRASE_COMMAND;
  return env;
}

/** An MCP client of this checkout's server, signing through the signer on `port`. */
async function mcpClient(port: number): Promise<Client> {
  const client = new Client({ name: 'mn-test', version: '0' });
  await client.connect(new StdioClientTransport({ command: TSX, args: [path.join(REPO, 'src', 'mcp-server.ts')], env: serverEnv(port), stderr: 'ignore' }));
  clients.push(client);
  return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args });
  const body = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
  return { isError: result.isError === true, body };
};

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mn-mcp-signer-home-')));
  const env = { MN_PASSPHRASE: PASSPHRASE };
  for (const name of ['alice', 'bob']) expect((await runCli(home, ['wallet', 'generate', name, '--json'], { env })).status).toBe(0);
  expect((await runCli(home, ['wallet', 'use', 'alice'], { env })).status).toBe(0);
  // The signer the owner started and unlocked: it has the passphrase, and no terminal to approve at.
  signer = await startSigner({ home, env, prompter: null });
}, 120_000);

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await signer?.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the MCP server with a signer', () => {
  it('lists the tools, with no confirm tool of its own', async () => {
    const client = await mcpClient(signer.port);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('midnight_wallet_list');
    expect(tools.map((tool) => tool.name)).not.toContain('midnight_confirm_operation');
    expect(tools.find((tool) => tool.name === 'midnight_wallet_generate')?.description).toContain('make it the active wallet');
  }, 60_000);

  it('runs a read tool in the signer and returns its result, stamped with the server\'s version', async () => {
    const client = await mcpClient(signer.port);
    const { isError, body } = await call(client, 'midnight_wallet_list', {});
    expect(isError).toBe(false);
    expect(body).toMatchObject({ wallets: expect.arrayContaining([expect.objectContaining({ name: 'alice' }), expect.objectContaining({ name: 'bob' })]), _serverVersion: expect.any(String) });
    const config = await call(client, 'midnight_config_get', { key: 'network' });
    expect(config.body).toMatchObject({ action: 'get', key: 'network' });
  }, 60_000);

  it('returns the signer\'s refusal of a write nobody can approve as APPROVAL_UNAVAILABLE, and nothing runs', async () => {
    const client = await mcpClient(signer.port);
    const { isError, body } = await call(client, 'midnight_wallet_remove', { name: 'bob' });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ error: true, code: 'APPROVAL_UNAVAILABLE', message: expect.stringContaining('No one could be asked to approve the request') });
    expect(body).not.toHaveProperty('token');
    expect(fs.existsSync(path.join(home, '.midnight', 'wallets', 'bob.json'))).toBe(true);
  }, 60_000);

  it('returns the code a tool\'s own failure carries in the signer', async () => {
    const client = await mcpClient(signer.port);
    const { body } = await call(client, 'midnight_address', { wallet: 'nobody', network: 'undeployed' });
    expect(body).toMatchObject({ error: true, code: 'WALLET_NOT_FOUND' });
    expectDeclaredToolResult('midnight_address', body);
  }, 60_000);

  it('refuses a call that names no tool of the registry, before the signer is asked', async () => {
    const client = await mcpClient(signer.port);
    const { body } = await call(client, 'midnight_confirm_operation', { token: 'x' });
    expect(body).toMatchObject({ error: true, code: 'INVALID_ARGS', message: 'Unknown tool: midnight_confirm_operation' });
  }, 60_000);
});

describe('the MCP server with no signer', () => {
  it('answers every tool call SIGNER_NOT_RUNNING, saying to start mn serve at a terminal', async () => {
    const port = await closedPort();
    const client = await mcpClient(port);
    const { isError, body } = await call(client, 'midnight_wallet_list', {});
    expect(isError).toBe(true);
    expect(body).toMatchObject({ error: true, code: 'SIGNER_NOT_RUNNING', message: expect.stringContaining(`start \`mn serve\` at a terminal (with --port ${port})`) });
    expectDeclaredToolResult('midnight_wallet_list', body);
  }, 60_000);

  it('still checks a call\'s parameters itself', async () => {
    const client = await mcpClient(await closedPort());
    const { body } = await call(client, 'midnight_config_get', { key: 'network', netwrok: 'preprod' });
    expect(body).toMatchObject({ error: true, code: 'INVALID_ARGS', message: 'Unknown parameter for midnight_config_get: netwrok\nIts parameters: key, network' });
  }, 60_000);
});
