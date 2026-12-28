// The MCP server sends its client to the signer's approval page: a write the
// signer (mn serve --approver page) put on its page reaches a client that takes
// URL elicitation as an elicitation/create in URL mode, naming the page; the
// approval itself is given on the page, and the call then returns the tool's
// result. Run through this checkout's MCP server over stdio, with a temporary
// home and a signer in the test's process; on undeployed with no passkey
// registered, so the page approves with its button.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { pageToolApprover } from '@kuiralabs/midnight-connect';
import { runCli } from '../../test-support/run-cli.ts';
import { browse } from '../../test-support/local-page.ts';
import { startSigner, type TestSigner } from './helpers/signer.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx');
const PASSPHRASE = 'correct horse battery staple';

let home: string;
let signer: TestSigner;
let client: Client;
const elicited: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mn-mcp-page-home-')));
  const env = { MN_PASSPHRASE: PASSPHRASE };
  for (const name of ['alice', 'bob']) expect((await runCli(home, ['wallet', 'generate', name, '--json'], { env })).status).toBe(0);
  expect((await runCli(home, ['wallet', 'use', 'alice'], { env })).status).toBe(0);
  signer = await startSigner({ home, env, approver: (_host, port) => pageToolApprover({ root: path.join(home, '.midnight'), passphrase: PASSPHRASE, port }) });
  const serverEnv = { ...process.env, HOME: home, NO_COLOR: '1', MN_SIGNER: String(signer.port) } as Record<string, string>;
  delete serverEnv.MN_PASSPHRASE;
  client = new Client({ name: 'mn-test', version: '0' }, { capabilities: { elicitation: { url: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    elicited.push(request.params as Record<string, unknown>);
    return { action: 'accept' };
  });
  await client.connect(new StdioClientTransport({ command: TSX, args: [path.join(REPO, 'src', 'mcp-server.ts')], env: serverEnv, stderr: 'ignore' }));
}, 120_000);

afterAll(async () => {
  await client?.close();
  await signer?.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('a write the signer puts on its approval page', () => {
  it('sends the client there by URL elicitation, and returns the tool\'s result once approved on the page', async () => {
    const call = client.callTool({ name: 'midnight_wallet_remove', arguments: { name: 'bob' } }, undefined, { timeout: 120_000 });
    await expect.poll(() => elicited.length, { timeout: 60_000 }).toBe(1);
    expect(elicited[0]).toEqual({
      mode: 'url',
      url: expect.stringMatching(new RegExp(`^http://localhost:${signer.port}/approve/[A-Za-z0-9_-]{22}$`)),
      elicitationId: expect.any(String),
      message: 'mn serve asks you to approve midnight_wallet_remove on its approval page.',
    });
    expect(fs.existsSync(path.join(home, '.midnight', 'wallets', 'bob.json'))).toBe(true);
    expect((await browse(elicited[0]!.url as string, 'POST', {})).status).toBe(200);
    const answer = await call as { content: Array<{ text: string }>; isError?: boolean };
    expect(answer.isError).toBeFalsy();
    expect(JSON.parse(answer.content[0]!.text)).toMatchObject({ wallet: 'bob', removed: true });
    expect(fs.existsSync(path.join(home, '.midnight', 'wallets', 'bob.json'))).toBe(false);
  }, 180_000);
});
