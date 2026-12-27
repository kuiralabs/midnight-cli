// A command that pays is given its payer by its caller. Without one it
// refuses before it touches a wallet; a command that pays nothing never asks
// for one. The serve payer reuses a running mn serve and leaves it running.
// The home directory is a temporary one; nothing here reaches a chain.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs, saveCliConfig, contractKeysFromSeed, NoPayerError, resolvePayingTarget, networkTargetOf, type NetworkName, createSdkWarningRouter, CancelledError, createHost } from '@kuiralabs/midnight-cli-core';
import { silentSpinner } from '@kuiralabs/midnight-cli-core/ui';
import { NoAccountError } from '@kuiralabs/midnight-grant';
import { ownServePayer, probeServeNetwork, servePayerAt } from '@kuiralabs/midnight-connect';
import { assertWalletCanPay } from '@kuiralabs/midnight-wallet';
import { contractDefinition } from '@kuiralabs/midnight-contract/commands';
import { grantDefinition } from '@kuiralabs/midnight-grant/commands';
import { cliCall } from './helpers/cli-call.ts';
import { stateRootIn } from '../../test-support/state-root-in.ts';
import { rcKeys } from '../../test-support/rc-engine.ts';
import { saveWalletConfig } from '../../test-support/plain-wallet.ts';
import { loadInstalledEngine } from '../../test-support/test-host.ts';
import { startStandInChain, type StandInChain } from '../../test-support/stand-in-chain.ts';

// The handlers, as the shell loads them.
const { default: contractCommand } = await contractDefinition.load();
const { default: grantCommand } = await grantDefinition.load();

// The host the tests' calls run in: nobody to ask, notices dropped.
const host = createHost({ engineLoader: loadInstalledEngine });

const ENDPOINTS = ['--node', 'ws://localhost:29944', '--indexer-ws', 'ws://localhost:28088/api/v4/graphql/ws', '--proof-server', 'http://localhost:26300'];

let home: string;
let origHome: string | undefined;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mn-payer-home-')));
  origHome = process.env.HOME;
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = origHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('resolvePayingTarget', () => {
  it('acts on undeployed when no network is given, with the endpoints given as flags', () => {
    const target = resolvePayingTarget(parseArgs(['contract', 'deploy', ...ENDPOINTS]), 'contract', 'deploy', stateRootIn(home), host);
    expect(target.network).toBe('undeployed');
    expect(target.endpoints).toEqual({ node: 'ws://localhost:29944', indexerWS: 'ws://localhost:28088/api/v4/graphql/ws', proofServer: 'http://localhost:26300' });
    expect(target.networkConfig.node).toBe('ws://localhost:29944');
    expect(target.networkConfig.indexer).toBe('http://localhost:28088/api/v4/graphql');
    expect(target.networkConfig.proofServer).toBe('http://localhost:26300');
  });

  it('acts on the network set with config set network when none is given, as every other command does', () => {
    saveCliConfig({ network: 'preprod' }, stateRootIn(home));
    expect(resolvePayingTarget(parseArgs(['contract', 'deploy']), 'contract', 'deploy', stateRootIn(home), host).network).toBe('preprod');
    expect(resolvePayingTarget(parseArgs(['contract', 'deploy', '--network', 'preview']), 'contract', 'deploy', stateRootIn(home), host).network).toBe('preview');
  });
});

describe('networkTargetOf', () => {
  const GIVEN = { node: 'ws://localhost:29944', indexerWS: 'ws://localhost:28088/api/v4/graphql/ws', proofServer: 'http://localhost:26300' };
  const hostAt = (root: string) => createHost({ paths: { stateRoot: root, home } });

  it('acts on undeployed when no network is given, with the endpoints given, under the host\'s state root', () => {
    const target = networkTargetOf(hostAt(stateRootIn(home)), GIVEN);
    expect(target.network).toBe('undeployed');
    expect(target.root).toBe(stateRootIn(home));
    expect(target.endpoints).toEqual(GIVEN);
    expect(target.networkConfig.indexer).toBe('http://localhost:28088/api/v4/graphql');
    expect(target.networkConfig.proofServer).toBe('http://localhost:26300');
  });

  it('acts on the network saved under each host\'s own state root, and on the one given over it', () => {
    const rootA = path.join(home, 'a');
    const rootB = path.join(home, 'b');
    saveCliConfig({ network: 'preprod' }, rootA);
    saveCliConfig({ network: 'preview' }, rootB);
    expect(networkTargetOf(hostAt(rootA), GIVEN).network).toBe('preprod');
    expect(networkTargetOf(hostAt(rootB), GIVEN).network).toBe('preview');
    expect(networkTargetOf(hostAt(rootA), { ...GIVEN, network: 'undeployed' }).network).toBe('undeployed');
  });

  it('refuses a name that is no network\'s', () => {
    expect(() => networkTargetOf(hostAt(stateRootIn(home)), { ...GIVEN, network: 'testnet' as NetworkName })).toThrow('Invalid network: "testnet"');
  });

  it('gives what resolvePayingTarget gives for the same flags', () => {
    const args = parseArgs(['contract', 'deploy', '--network', 'undeployed', ...ENDPOINTS]);
    const { host: _a, ...fromArgs } = resolvePayingTarget(args, 'contract', 'deploy', stateRootIn(home), host);
    const { host: _b, ...fromChoice } = networkTargetOf(hostAt(stateRootIn(home)), { network: 'undeployed', ...GIVEN });
    expect(fromChoice).toEqual(fromArgs);
  });
});

describe('a command called without a payer', () => {
  it.each(['deploy', 'call'])('contract %s refuses, naming itself', async (subcommand) => {
    const refused = cliCall(contractCommand, parseArgs(['contract', subcommand, ...ENDPOINTS]));
    await expect(refused).rejects.toThrow(NoPayerError);
    await expect(refused).rejects.toThrow(`contract ${subcommand} submits a transaction, but its caller gave it no payer to pay with.`);
  });

  it('contract inspect reads local files and asks for no payer', async () => {
    await expect(cliCall(contractCommand, parseArgs(['contract', 'inspect', '--path', home]))).rejects.toThrow(`No compiled contract found in ${home}`);
  });

  it('grant deploy refuses before it opens the wallet', async () => {
    fs.mkdirSync(path.join(home, '.midnight', 'wallets'), { recursive: true });
    // A wallet file that can't be unlocked: reaching the wallet would fail differently.
    fs.writeFileSync(path.join(home, '.midnight', 'wallets', 'alice.json'), '{}');
    await expect(cliCall(grantCommand, parseArgs(['grant', 'deploy', '--wallet', 'alice', '--json', ...ENDPOINTS]))).rejects.toThrow(NoPayerError);
  });

  it('grant status pays nothing and asks for no payer', async () => {
    await expect(cliCall(grantCommand, parseArgs(['grant', 'status', '--wallet', 'alice', '--json', ...ENDPOINTS]))).rejects.toThrow(NoAccountError);
  });
});

describe('the serve payer', () => {
  // A running `mn serve`: a real JSON-RPC WebSocket server answering the
  // probes the reuse check makes, for the requested chain.
  // The chain it serves is a stand-in (stand-in-chain.ts): a serve is started
  // only once the chain's endpoints answer.
  // A wallet of the test's own, active, that the running serve pays from.
  let chain: StandInChain;
  beforeEach(async () => { chain = await startStandInChain(); });
  afterEach(() => chain.close());
  const chainFlags = () => ['--node', chain.node, '--indexer-ws', chain.indexerWS, '--proof-server', chain.proofServer];
  const SEED = Buffer.alloc(32, 3);
  function activeWallet(): string {
    const dir = path.join(home, '.midnight', 'wallets');
    fs.mkdirSync(dir, { recursive: true });
    const addresses = rcKeys.unshieldedAddresses(SEED);
    saveWalletConfig({ seed: SEED.toString('hex'), addresses, createdAt: new Date(0).toISOString() }, path.join(dir, 'payer.json'));
    saveCliConfig({ network: 'undeployed', wallet: 'payer' }, stateRootIn(home));
    return addresses.undeployed;
  }

  async function runningServe(unshieldedAddress?: string) {
    const { WebSocketServer } = await import('ws');
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    wss.on('connection', (ws) => ws.on('message', (data) => {
      const req = JSON.parse(data.toString());
      const result = req.method === 'connect' ? { networkId: 'undeployed' }
        : req.method === 'getConnectionStatus' ? { status: 'connected', networkId: 'undeployed' }
        : req.method === 'getConfiguration' ? { substrateNodeUri: chain.node, indexerWsUri: chain.indexerWS }
        : req.method === 'getUnshieldedAddress' && unshieldedAddress !== undefined ? { unshieldedAddress }
        : null;
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
    }));
    const port = (wss.address() as import('node:net').AddressInfo).port;
    return { port, wss, close: () => new Promise<void>((r) => wss.close(() => r())) };
  }

  it('serves the wallet through a running mn serve, with its contract keys, and leaves it running when stopped', async () => {
    const serve = await runningServe(activeWallet());
    const said: string[] = [];
    try {
      const target = resolvePayingTarget(parseArgs(['contract', 'deploy', ...chainFlags()]), 'contract', 'deploy', stateRootIn(home), host);
      const served = await servePayerAt(serve.port).serve(target, undefined, silentSpinner((message) => said.push(message)), createSdkWarningRouter().openCall().warnings, undefined);
      expect(served.port).toBe(serve.port);
      expect(served.contractKeys).toEqual(contractKeysFromSeed(SEED));
      expect(said).toEqual([`Reusing existing mn serve on port ${serve.port}`, `mn serve ready (port ${serve.port})`]);
      await served.stop();
      expect(await probeServeNetwork(serve.port)).toBe('undeployed');
    } finally {
      await serve.close();
    }
  });

  // Regression: mn serve ran its tool calls with the payer above, which found
  // mn serve itself on the port, so a contract call the owner had approved
  // asked again for its balance and its submit.
  it("mn serve's own payer never reaches a running serve that could pay: it opens the wallet itself", async () => {
    const serve = await runningServe(activeWallet());
    let connections = 0;
    serve.wss.on('connection', () => { connections += 1; });
    const said: string[] = [];
    const controller = new AbortController();
    try {
      const target = resolvePayingTarget(parseArgs(['contract', 'deploy', ...chainFlags()]), 'contract', 'deploy', stateRootIn(home), host);
      // Stopped once it opens the wallet itself: the stand-in chain syncs no wallet.
      const served = ownServePayer.serve(target, undefined, silentSpinner((message) => {
        said.push(message);
        if (message.startsWith('Building wallet facade')) controller.abort();
      }), createSdkWarningRouter().openCall().warnings, controller.signal);
      await expect(served).rejects.toBeInstanceOf(CancelledError);
      expect(connections).toBe(0);
      expect(said).toContain('Building wallet facade...');
      expect(said.some((message) => message.startsWith('Reusing'))).toBe(false);
    } finally {
      await serve.close();
    }
  });

  it('serves nothing for a call already cancelled, not even probing the running serve', async () => {
    const serve = await runningServe();
    const said: string[] = [];
    try {
      const target = resolvePayingTarget(parseArgs(['contract', 'deploy', ...chainFlags()]), 'contract', 'deploy', stateRootIn(home), host);
      const controller = new AbortController();
      controller.abort();
      await expect(servePayerAt(serve.port).serve(target, undefined, silentSpinner((message) => said.push(message)), createSdkWarningRouter().openCall().warnings, controller.signal)).rejects.toBeInstanceOf(CancelledError);
      expect(said).toEqual([]);
    } finally {
      await serve.close();
    }
  });

  it('checks no wallet for a call already cancelled', async () => {
    const target = resolvePayingTarget(parseArgs(['contract', 'deploy', ...chainFlags()]), 'contract', 'deploy', stateRootIn(home), host);
    const controller = new AbortController();
    controller.abort();
    // Not cancelled, this would fail on the missing wallet file.
    await expect(assertWalletCanPay(target, 'nobody', silentSpinner(), controller.signal)).rejects.toBeInstanceOf(CancelledError);
  });
});
