// The tool runner mn serve (the signer) runs an agent's tool calls with: a
// call is checked, a tool that moves funds, changes an account or deletes a
// seed is described for the owner's approval with its wallet and network
// pinned, and nothing runs until it is run. In this process, with a host on a
// temporary home and an account on record as an earlier mn left it: nothing
// reaches a chain.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asReported, classifyError, MIDNIGHT_DIR, type PreparedToolCall, settingsFromEnvironment, type ToolRunner } from '@kuiralabs/midnight-cli-core';
import { servePayer } from '@kuiralabs/midnight-connect';
import { freshGrantee, grantRequestFor, grantRequestLink } from '@kuiralabs/midnight-account-chain/agent';
import { installedCommands } from '../lib/installed-commands.ts';
import { createToolRunner } from '../lib/mcp/tool-runner.ts';
import { testHost } from '../../test-support/test-host.ts';
import { runCli } from '../../test-support/run-cli.ts';
import { expectDeclaredToolResult } from './helpers/expect-declared.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PASSPHRASE = 'correct horse battery staple';
const ENDPOINTS = { node: 'ws://localhost:29944', 'indexer-ws': 'ws://localhost:28088/api/v4/graphql/ws', 'proof-server': 'http://localhost:26300' };
// How a description names those endpoints.
const VIA = '. Endpoints: node ws://localhost:29944, indexer ws://localhost:28088/api/v4/graphql/ws, proof server http://localhost:26300';
// Endpoints nothing listens on, for a check that would read the chain (a deploy's description prices the deploy first), and how a description names them.
const CLOSED = { node: 'ws://127.0.0.1:1', 'indexer-ws': 'ws://127.0.0.1:1/api/v4/graphql/ws', 'proof-server': 'http://127.0.0.1:1' };
const VIA_CLOSED = '. Endpoints: node ws://127.0.0.1:1, indexer ws://127.0.0.1:1/api/v4/graphql/ws, proof server http://127.0.0.1:1';

// An account's records as mn 0.6.0-rc.10 left them.
const ACCOUNT = '5e'.repeat(32);
const OWNER_RECORD = { contractAddress: ACCOUNT, deviceArm: 'k1', deviceSk: '4f'.repeat(32), bootSalt: '3a'.repeat(32), encryptionSecret: '2b'.repeat(32) };

/** `text` as a regular expression matching it literally. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let home: string;
let recordsDir: string;
let dappDir: string;
let runner: ToolRunner;

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mn-tool-runner-home-')));
  const env = { MN_PASSPHRASE: PASSPHRASE };
  for (const name of ['alice', 'bob', 'carol']) expect((await runCli(home, ['wallet', 'generate', name, '--json'], { env })).status).toBe(0);
  expect((await runCli(home, ['wallet', 'use', 'alice'], { env })).status).toBe(0);
  // An account on record for alice.
  recordsDir = path.join(home, '.midnight', 'accounts', 'undeployed', 'alice');
  fs.mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(recordsDir, 'owner.json'), JSON.stringify(OWNER_RECORD), { mode: 0o600 });
  // A compiled contract, as compactc leaves it.
  dappDir = path.join(home, 'dapp');
  const compiler = path.join(dappDir, 'managed', 'counter', 'compiler');
  fs.mkdirSync(compiler, { recursive: true });
  fs.writeFileSync(path.join(compiler, 'contract-info.json'), JSON.stringify({
    'compiler-version': '0.36.0', 'language-version': '0.28.0', 'runtime-version': '0.21.0',
    circuits: [
      { name: 'increment', pure: false, proof: true, arguments: [], 'result-type': { 'type-name': 'Tuple', types: [] } },
      { name: 'bid', pure: false, proof: true, arguments: [{ name: 'amount', type: { 'type-name': 'Uint', maxval: 18446744073709551615 } }], 'result-type': { 'type-name': 'Tuple', types: [] } },
    ],
    witnesses: [],
  }));

  // The signer's host: this home, the passphrase it was unlocked with, no terminal (nothing here asks).
  const host = testHost({
    settings: () => settingsFromEnvironment({ ...process.env, ...env }),
    paths: () => ({ stateRoot: path.join(home, MIDNIGHT_DIR), home }),
  });
  runner = createToolRunner(installedCommands, { host, payer: servePayer });
}, 120_000);

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** What a call ended with as the MCP server reports it: its code (as classified from the registry) and message. */
function failure(tool: string, err: unknown): { error: true; code: string; message: string } {
  const reported = asReported(err instanceof Error ? err : new Error(String(err)));
  const body = { error: true as const, code: classifyError(reported, installedCommands).errorCode, message: reported.message };
  expectDeclaredToolResult(tool, body);
  return body;
}

/** The call prepared, or what refused it. */
async function prepare(tool: string, params: Record<string, unknown>): Promise<PreparedToolCall | ReturnType<typeof failure>> {
  try {
    return await runner.prepare(tool, params);
  } catch (err) {
    return failure(tool, err);
  }
}

/** The call prepared and run (as the owner approved it), its result or what refused it. */
async function run(tool: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return await runner.run(await runner.prepare(tool, params));
  } catch (err) {
    return failure(tool, err);
  }
}

/** The description the owner approves; fails when the call was refused or needs no approval. */
async function described(tool: string, params: Record<string, unknown>): Promise<string> {
  const prepared = await prepare(tool, params);
  expect('error' in prepared ? prepared.message : undefined).toBeUndefined();
  expect((prepared as PreparedToolCall).approval, `${tool} needs approval`).toBeDefined();
  return (prepared as PreparedToolCall).approval!.description;
}

/** Every file under the home, with its contents: what a call that does nothing leaves as it was. */
function homeState(): Record<string, string> {
  const state: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else state[path.relative(home, full)] = fs.readFileSync(full, 'base64');
    }
  };
  walk(home);
  return state;
}

const ARTEFACT_CACHE_COMPILER_FILE = /^\.midnight\/account-artifacts\/[0-9a-f]{16}\/compiler\/[^/]+$/;
const withoutArtefactCache = (state: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(state).filter(([file]) => !ARTEFACT_CACHE_COMPILER_FILE.test(file)));

describe('every tool that acts is described for approval, and does nothing until it is run', () => {
  const ADDRESS = 'ab'.repeat(32);
  // A grant request as an agent sends it, for alice's account.
  const link = (): string => grantRequestLink(grantRequestFor(
    { account: ACCOUNT, clientId: 'rdns:org.example.agent', grantee: freshGrantee('k1'), readSecret: new Uint8Array(32).fill(7) },
    3, new Uint8Array(32).fill(0x9a), 2,
  ));
  const cases: Array<[string, () => Record<string, unknown>, () => string | RegExp]> = [
    ['midnight_transfer', () => ({ to: 'carol', amount: '5', wallet: 'alice', network: 'undeployed', ...ENDPOINTS }), () => 'Send 5 NIGHT from alice to carol on undeployed' + VIA],
    ['midnight_transfer', () => ({ recipients: [{ to: 'carol', amount: '5' }, { to: 'bob', amount: '2.5' }, { to: 'carol', amount: '1' }], wallet: 'alice', network: 'undeployed', ...ENDPOINTS }),
      () => 'Send 8.5 NIGHT in all from alice on undeployed, in one transaction: 5 NIGHT to carol, 2.5 NIGHT to bob, 1 NIGHT to carol' + VIA],
    // The deploy is priced first; with the chain out of reach the description says why its cost is missing.
    ['midnight_contract_deploy', () => ({ path: dappDir, wallet: 'alice', network: 'undeployed', ...CLOSED }),
      () => new RegExp(`^${escapeRegExp(`Deploy contract from ${dappDir} as alice on undeployed. Its cost could not be worked out first (`)}.+\\)${escapeRegExp(VIA_CLOSED)}$`)],
    ['midnight_contract_call', () => ({ path: dappDir, address: ADDRESS, circuit: 'increment', wallet: 'alice', network: 'undeployed', ...ENDPOINTS }), () => `Call circuit increment on contract ${ADDRESS} as alice on undeployed` + VIA],
    ['midnight_grant_deploy', () => ({ wallet: 'carol', network: 'undeployed', ...ENDPOINTS }), () => "Deploy an account for carol on undeployed; its owner key is made on this machine and kept encrypted under mn's passphrase" + VIA],
    ['midnight_grant_deposit', () => ({ amount: '2', wallet: 'alice', network: 'undeployed', ...ENDPOINTS }), () => `Deposit 2 shielded NIGHT (2000000 in the smallest unit) from wallet alice into its account ${ACCOUNT} on undeployed` + VIA],
    ['midnight_grant_issue', () => ({ link: link(), wallet: 'alice', network: 'undeployed', ...ENDPOINTS }), () => new RegExp(`^Issue a grant on alice's account on undeployed, letting an agent spend from it within these terms .*${ACCOUNT}[\\s\\S]*\\. Endpoints: node ws://localhost:29944, indexer ws://localhost:28088/api/v4/graphql/ws, proof server http://localhost:26300$`)],
    ['midnight_grant_revoke', () => ({ grant: '3', wallet: 'alice', network: 'undeployed', ...ENDPOINTS }), () => "Revoke grant 3 on alice's account on undeployed" + VIA],
    ['midnight_grant_revoke_all', () => ({ wallet: 'alice', network: 'undeployed', ...ENDPOINTS }), () => "Revoke every grant on alice's account on undeployed" + VIA],
    ['midnight_wallet_remove', () => ({ name: 'carol' }), () => 'Remove wallet carol: its file, and the seed in it, is deleted from this machine'],
  ];

  it.each(cases)('%s', async (tool, params, description) => {
    const before = withoutArtefactCache(homeState());
    const prepared = await prepare(tool, params());

    expect('error' in prepared ? prepared.message : undefined).toBeUndefined();
    const { approval } = prepared as PreparedToolCall;
    expect(approval).toBeDefined();
    const expected = description();
    if (typeof expected === 'string') expect(approval!.description).toBe(expected);
    else expect(approval!.description).toMatch(expected);
    // The one thing a check may leave: the account's artefact cache, set up when an
    // issue's preview opens the account, holding a copy of the installed contract's
    // compiler files (no network, no keys).
    const after = withoutArtefactCache(homeState());
    expect(Object.keys(after).filter((file) => !(file in before)), 'files the call wrote').toEqual([]);
    expect(after).toStrictEqual(before);
  }, 60_000);
});

describe('what the owner is told besides the description', () => {
  it('names the network and the wallet the call acts as, pinned in its parameters', async () => {
    const prepared = await prepare('midnight_transfer', { to: 'carol', amount: '5', ...ENDPOINTS });
    expect(prepared).toMatchObject({
      tool: 'midnight_transfer',
      params: { to: 'carol', amount: '5', wallet: 'alice', network: 'undeployed' },
      approval: { network: 'undeployed', wallet: 'alice' },
    });
  });

  it('names no wallet for a tool that acts on none, and the saved network', async () => {
    const prepared = await prepare('midnight_wallet_remove', { name: 'carol' });
    expect(prepared).toStrictEqual({
      tool: 'midnight_wallet_remove',
      params: { name: 'carol' },
      approval: { description: 'Remove wallet carol: its file, and the seed in it, is deleted from this machine', network: 'undeployed' },
    });
  });

  it('asks nothing for a tool that only reads', async () => {
    expect(await prepare('midnight_wallet_list', {})).toStrictEqual({ tool: 'midnight_wallet_list', params: {} });
    expect(await run('midnight_wallet_list', {})).toMatchObject({ wallets: expect.arrayContaining([expect.objectContaining({ name: 'alice' })]) });
  });
});

describe('a call the runner refuses before anything runs', () => {
  it('an unknown tool', async () => {
    const refused = await runner.prepare('midnight_nope', {}).catch((err: unknown) => err);
    expect(refused).toMatchObject({ code: 'INVALID_ARGS', message: 'Unknown tool: midnight_nope' });
  });

  it('a parameter outside the tool\'s schema', async () => {
    expect(await prepare('midnight_config_get', { key: 'network', netwrok: 'preprod' })).toMatchObject({
      error: true, code: 'INVALID_ARGS', message: 'Unknown parameter for midnight_config_get: netwrok\nIts parameters: key, network',
    });
  });

  it('a parameter of the wrong type, on a tool behind approval', async () => {
    expect(await prepare('midnight_wallet_generate', { name: 'alice', force: 'true' })).toMatchObject({
      error: true, code: 'INVALID_ARGS', message: 'Invalid parameter for midnight_wallet_generate: force must be true or false, not "true"',
    });
  });
});

describe('midnight_grant_deposit', () => {
  it('is described with the amount in both units and the account, and deposits nothing', async () => {
    expect(await described('midnight_grant_deposit', { amount: '1.5', wallet: 'alice', network: 'undeployed', ...ENDPOINTS }))
      .toBe(`Deposit 1.5 shielded NIGHT (1500000 in the smallest unit) from wallet alice into its account ${ACCOUNT} on undeployed${VIA}`);
    // Nothing was built or kept: the records are as they were, and no private state was opened.
    expect(fs.readdirSync(recordsDir)).toEqual(['owner.json']);
    expect(JSON.parse(fs.readFileSync(path.join(recordsDir, 'owner.json'), 'utf8'))).toEqual(OWNER_RECORD);
  }, 60_000);

  it('names the token, by its raw type, and the amount in its smallest unit when one is given', async () => {
    const token = '02005c8a9e3d6e3a2b0e1c4f7d9a8b6c5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b';
    expect(await described('midnight_grant_deposit', { amount: '9007199254740993', token, wallet: 'alice', network: 'undeployed', ...ENDPOINTS }))
      .toBe(`Deposit 9007199254740993 of shielded token ${token} (in its smallest unit) from wallet alice into its account ${ACCOUNT} on undeployed${VIA}`);
    expect(fs.readdirSync(recordsDir)).toEqual(['owner.json']);
  }, 60_000);

  it('refuses a token that is not a raw token type before the owner is asked', async () => {
    expect(await prepare('midnight_grant_deposit', { amount: '5', token: 'night', wallet: 'alice', network: 'undeployed', ...ENDPOINTS })).toMatchObject({ error: true, code: 'INVALID_ARGS' });
  }, 60_000);

  it('refuses a deposit that can\'t run before the owner is asked', async () => {
    expect(await prepare('midnight_grant_deposit', { amount: '1.0000001', wallet: 'alice', network: 'undeployed', ...ENDPOINTS })).toMatchObject({ error: true, code: 'INVALID_ARGS' });
  }, 60_000);
});

describe('endpoints in what the owner approves', () => {
  it('names one set with config for the network, and leaves out what is the network\'s own', async () => {
    const file = path.join(home, '.midnight', 'config.json');
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    fs.writeFileSync(file, JSON.stringify({ ...(before === undefined ? {} : JSON.parse(before)), networks: { undeployed: { 'proof-server': 'http://proofs.example:6300' } } }));
    try {
      expect(await described('midnight_transfer', { to: 'carol', amount: '5', wallet: 'alice', network: 'undeployed', node: ENDPOINTS.node, 'indexer-ws': ENDPOINTS['indexer-ws'] }))
        .toBe('Send 5 NIGHT from alice to carol on undeployed. Endpoints: node ws://localhost:29944, indexer ws://localhost:28088/api/v4/graphql/ws, proof server http://proofs.example:6300 (set with config)');
    } finally {
      if (before === undefined) fs.rmSync(file);
      else fs.writeFileSync(file, before);
    }
  });

  it('names none for a tool that takes no endpoints', async () => {
    expect(await described('midnight_wallet_remove', { name: 'carol' })).toBe('Remove wallet carol: its file, and the seed in it, is deleted from this machine');
  });
});

describe('midnight_wallet_generate with force', () => {
  const walletFile = (name: string) => path.join(home, '.midnight', 'wallets', `${name}.json`);

  it('is described naming what is deleted, and replaces nothing', async () => {
    const before = fs.readFileSync(walletFile('carol'), 'utf8');
    expect(await described('midnight_wallet_generate', { name: 'carol', force: true }))
      .toBe('Replace wallet carol: its file, and the seed in it, is deleted from this machine and a new wallet written in its place');
    expect(fs.readFileSync(walletFile('carol'), 'utf8')).toBe(before);
  });

  it('says nothing is replaced when no wallet has the name', async () => {
    expect(await described('midnight_wallet_generate', { name: 'dave', force: true })).toBe('Create wallet dave (no wallet of that name exists, so nothing is replaced)');
    expect(fs.existsSync(walletFile('dave'))).toBe(false);
  });

  it('replaces the wallet once run', async () => {
    const before = JSON.parse(fs.readFileSync(walletFile('carol'), 'utf8')) as { addresses: Record<string, string> };
    const done = await run('midnight_wallet_generate', { name: 'carol', force: true });

    expect(done.error, String(done.message)).toBeUndefined();
    const after = JSON.parse(fs.readFileSync(walletFile('carol'), 'utf8')) as { addresses: Record<string, string> };
    expect(after.addresses.undeployed).not.toBe(before.addresses.undeployed);
    // Generating makes the new wallet active; alice stays the active one for the tests after.
    await run('midnight_wallet_use', { name: 'alice' });
  }, 60_000);

  it('needs no approval without force, and refuses a wallet that exists', async () => {
    expect((await prepare('midnight_wallet_generate', { name: 'bob' })) as PreparedToolCall).toStrictEqual({ tool: 'midnight_wallet_generate', params: { name: 'bob' } });
    const refused = await run('midnight_wallet_generate', { name: 'bob' });
    expect(String(refused.message)).toContain('Wallet "bob" already exists');
    expect(refused.code).toBe('INVALID_ARGS');
  });
});

// Regression: what the user confirmed for swap_make didn't say where the offer file would be written.
describe('midnight_swap_make', () => {
  const terms = { give: '10', 'give-token': 'aa'.repeat(32), want: '7', 'want-token': 'bb'.repeat(32), wallet: 'alice', network: 'undeployed', ...ENDPOINTS };

  it('names where the offer file is written: out as an absolute path, else offer-<id>.json in the signer\'s folder', async () => {
    const out = path.join(home, 'offers', 'mine.json');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    expect(await described('midnight_swap_make', { ...terms, out })).toBe(`Offer 10 of token ${'aa'.repeat(32)} for 7 of token ${'bb'.repeat(32)} from wallet alice on undeployed, splitting a coin first (a fee in Dust) when none is worth exactly the amount given; that coin stays committed until the offer is taken. The offer file is written to ${out}${VIA}`);
    expect(await described('midnight_swap_make', { ...terms, out: 'mine.json' })).toContain(`The offer file is written to ${path.join(REPO, 'mine.json')}${VIA}`);
    expect(await described('midnight_swap_make', terms)).toContain(`The offer file is written to ${path.join(REPO, 'offer-<id>.json')}${VIA}`);
  });

  // Regression: an out in a folder that doesn't exist was found only after the offer was submitted (UNKNOWN ENOENT, an open offer with no file).
  it('refuses an out in a folder that does not exist before the owner is asked', async () => {
    const refused = await prepare('midnight_swap_make', { ...terms, out: path.join(home, 'no-such-folder', 'mine.json') });
    expect(refused).toMatchObject({ error: true, code: 'INVALID_ARGS', message: expect.stringContaining('does not exist') });
  });

  it('refuses an out that exists before the owner is asked', async () => {
    const out = path.join(home, 'taken.json');
    fs.writeFileSync(out, '{}');
    expect(await prepare('midnight_swap_make', { ...terms, out })).toMatchObject({ error: true, code: 'INVALID_ARGS', message: `${out} already exists; an offer file is never written over another` });
  });
});

// Regression: a token ran as whatever wallet was active when it was
// confirmed, so switching the active wallet between the two steps spent from
// a wallet the user never confirmed.
describe('an approval pins the wallet and network it was asked for', () => {
  const UNREACHABLE = { node: 'ws://127.0.0.1:1', 'indexer-ws': 'ws://127.0.0.1:1/api/v4/graphql/ws', 'proof-server': 'http://127.0.0.1:1' };
  const OFFER = 'cd'.repeat(32);

  it('names the active wallet and network in what the owner approves, and runs as them after the active wallet changed', async () => {
    await run('midnight_wallet_generate', { name: 'frank' });
    await run('midnight_wallet_use', { name: 'alice' });
    // An open offer on record for frank only: run as frank, the cancel would find it and go to the network.
    const frank = JSON.parse(fs.readFileSync(path.join(home, '.midnight', 'wallets', 'frank.json'), 'utf8')) as { addresses: Record<string, string> };
    const offers = path.join(home, '.midnight', 'swap-offers', 'undeployed');
    fs.mkdirSync(offers, { recursive: true });
    fs.writeFileSync(path.join(offers, `${frank.addresses.undeployed}.json`), JSON.stringify({ offers: [{
      id: OFFER, terms: { give: { token: '00'.repeat(32), amount: '1' }, want: { token: '01'.repeat(32), amount: '1' } },
      nullifiers: ['ef'.repeat(32)], madeAt: new Date(0).toISOString(), expiresAt: new Date(0).toISOString(),
    }] }));

    const prepared = await prepare('midnight_swap_cancel', { id: OFFER.slice(0, 8), ...UNREACHABLE });
    expect('error' in prepared ? prepared.message : undefined).toBeUndefined();
    expect((prepared as PreparedToolCall).approval!.description).toMatch(/^Cancel swap offer cdcdcdcd of wallet alice on undeployed, /);

    await run('midnight_wallet_use', { name: 'frank' });
    try {
      // Run as alice, who has no such offer: refused from mn's record, nothing sent.
      const done = await runner.run(prepared as PreparedToolCall).catch((err: unknown) => failure('midnight_swap_cancel', err));
      expect(done).toMatchObject({ error: true, code: 'INVALID_ARGS', message: expect.stringContaining('This wallet has no open offer cdcdcdcd') });
    } finally {
      await run('midnight_wallet_use', { name: 'alice' });
    }
  }, 60_000);
});

describe('midnight_wallet_remove', () => {
  const walletFile = (name: string) => path.join(home, '.midnight', 'wallets', `${name}.json`);

  it('is described naming what is deleted, and removes nothing', async () => {
    expect(await described('midnight_wallet_remove', { name: 'bob' })).toBe('Remove wallet bob: its file, and the seed in it, is deleted from this machine');
    expect(fs.existsSync(walletFile('bob'))).toBe(true);
  });

  it('refuses the active wallet before the owner is asked', async () => {
    const refused = await prepare('midnight_wallet_remove', { name: 'alice' });
    expect(refused).toMatchObject({ error: true, code: 'INVALID_ARGS', message: expect.stringContaining('Cannot remove the active wallet "alice"') });
    expect(fs.existsSync(walletFile('alice'))).toBe(true);
  });

  it('removes the wallet once run', async () => {
    expect(await run('midnight_wallet_remove', { name: 'bob' })).toMatchObject({ wallet: 'bob', removed: true });
    expect(fs.existsSync(walletFile('bob'))).toBe(false);
  });
});

describe('midnight_transfer with recipients', () => {
  it.each([
    ['to and amount with recipients', { to: 'bob', amount: '1', recipients: [{ to: 'carol', amount: '5' }] }, 'Give either to and amount, or recipients, not both.'],
    ['an empty list', { recipients: [] }, 'The transfer lists no recipients'],
    ['an unknown recipient, named by its place', { recipients: [{ to: 'carol', amount: '5' }, { to: 'nobody', amount: '1' }] }, 'Recipient 2 of 2 ("nobody"): Unknown recipient "nobody"'],
    ['an amount that is not one, named by its place', { recipients: [{ to: 'carol', amount: 'ten' }, { to: 'bob', amount: '1' }] }, 'Recipient 1 of 2 ("carol"): Invalid amount: "ten"'],
    ['an item without an amount', { recipients: [{ to: 'carol' }] }, 'recipients item 1 has no amount'],
    ['an item with a field it does not take', { recipients: [{ to: 'carol', amount: '1', memo: 'x' }] }, 'recipients item 1 has memo'],
  ])('refuses %s before the owner is asked', async (_case, params, message) => {
    const refused = await prepare('midnight_transfer', { ...params, wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(refused).toMatchObject({ error: true, code: 'INVALID_ARGS', message: expect.stringContaining(message) });
  }, 60_000);
});

// Mistakes in what the agent passed are INVALID_ARGS, as on the command line, not UNKNOWN.
describe('an agent\'s mistakes', () => {
  it('a contract name the project does not have', async () => {
    expect(await run('midnight_contract_inspect', { path: dappDir, name: 'nope' })).toMatchObject({ error: true, code: 'INVALID_ARGS', message: expect.stringContaining('Contract "nope" not found') });
  });
});

// The seed and mnemonic stay out of the agent's context: there is no tool that
// reveals a seed, and generating one used to return both.
describe('midnight_wallet_generate', () => {
  it('returns no seed or mnemonic, and says how the user sees them', async () => {
    const made = await run('midnight_wallet_generate', { name: 'erin' });
    expect(made.error, String(made.message)).toBeUndefined();
    expect(made).not.toHaveProperty('seed');
    expect(made).not.toHaveProperty('mnemonic');
    expect(JSON.stringify(made)).not.toMatch(/\b[0-9a-f]{64,}\b/);
    expect(made).toMatchObject({ name: 'erin', active: true, seedShown: expect.stringContaining('midnight wallet seed erin') });
    await run('midnight_wallet_use', { name: 'alice' });
  }, 60_000);
});

// A circuit's arguments are private inputs to its proof: the text the owner
// approves (which the signer's terminal shows) says arguments were given,
// never what they are.
describe('a contract call or deploy given arguments', () => {
  const ADDRESS = 'ab'.repeat(32);
  const SECRET = 913_377_331;

  it('describes the call without its arguments, given inline or in a file', async () => {
    const inline = await described('midnight_contract_call', { path: dappDir, address: ADDRESS, circuit: 'bid', args: JSON.stringify({ amount: SECRET }), wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(inline).toBe(`Call circuit bid on contract ${ADDRESS} as alice on undeployed with arguments (given, not shown)` + VIA);

    const file = path.join(home, 'bid.json');
    fs.writeFileSync(file, JSON.stringify({ amount: SECRET }), { mode: 0o600 });
    const fromFile = await described('midnight_contract_call', { path: dappDir, address: ADDRESS, circuit: 'bid', 'args-file': file, wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(fromFile).toBe(`Call circuit bid on contract ${ADDRESS} as alice on undeployed with arguments from the file ${file}` + VIA);
  }, 60_000);

  it('describes a deploy without its constructor arguments', async () => {
    const description = await described('midnight_contract_deploy', { path: dappDir, args: JSON.stringify([SECRET]), wallet: 'alice', network: 'undeployed', ...CLOSED });
    expect(description).toMatch(new RegExp(`^${escapeRegExp(`Deploy contract from ${dappDir} as alice on undeployed with constructor arguments (given, not shown). `)}`));
    expect(description).not.toContain(String(SECRET));
  }, 60_000);

  // The private-state secret is the contract owner's: a tool call names its file, never what it holds.
  it('describes a call given the private-state secret in a file without it, and refuses a bad one without quoting it', async () => {
    const key = 'e7'.repeat(32);
    const file = path.join(home, 'owner.key');
    fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
    const description = await described('midnight_contract_call', { path: dappDir, address: ADDRESS, circuit: 'bid', args: JSON.stringify({ amount: 1 }), 'secret-key-file': file, wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(description).toBe(`Call circuit bid on contract ${ADDRESS} as alice on undeployed with arguments (given, not shown), the private-state secret from the file ${file}` + VIA);
    expect(description).not.toContain(key);
    fs.writeFileSync(file, 'not-a-key-but-private\n', { mode: 0o600 });
    const bad = await prepare('midnight_contract_call', { path: dappDir, address: ADDRESS, circuit: 'bid', args: JSON.stringify({ amount: 1 }), 'secret-key-file': file, wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(bad).toMatchObject({ error: true });
    expect(JSON.stringify(bad)).not.toContain('not-a-key-but-private');
  }, 60_000);

  it('refuses --args - (a tool call has no standard input), and a refusal quotes no argument', async () => {
    const stdin = await prepare('midnight_contract_call', { path: dappDir, address: ADDRESS, circuit: 'bid', args: '-', wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(stdin).toMatchObject({ error: true, message: expect.stringContaining('Give them with --args-file <path>') });
    const wrong = await prepare('midnight_contract_call', { path: dappDir, address: ADDRESS, circuit: 'bid', args: JSON.stringify(String(SECRET)), wallet: 'alice', network: 'undeployed', ...ENDPOINTS });
    expect(wrong).toMatchObject({ error: true });
    expect(JSON.stringify(wrong)).not.toContain(String(SECRET));
  }, 60_000);
});
