// The payer mn's own CLI and MCP server pass to the commands that pay: the
// wallet behind mn serve. A contract's scripts reach it as a server; a command
// that pays in this process calls the same DApp connector's handlers directly.
//
// The server is loaded when first needed, so a command that pays nothing
// doesn't load it.

import { DEFAULT_SERVE_PORT, OWN_COMMAND_DUST_WAIT_MS, type ConnectOptions, type Payer, type PayingTarget, type ServedWallet, sdkSetOf, sessionOver, type WalletSession, type CallSdkWarnings } from '@kuiralabs/midnight-cli-core';
import type { Spinner } from '@kuiralabs/midnight-cli-core/ui';
import { assertWalletCanPay } from '@kuiralabs/midnight-wallet';
import { assertNetworkReady } from '@kuiralabs/midnight-chain';

/** A ledger-9 chain, and the indexer, the node and the proof server answer, before a wallet is served or opened to pay: the wallet SDK would retry one it can't reach. */
const assertCanServe = ({ network, networkConfig }: PayingTarget, signal: AbortSignal | undefined): Promise<void> =>
  assertNetworkReady(network, networkConfig, { proofServer: true }, { signal });

/**
 * An mn serve for the command's network and wallet: the one already on
 * `port` when it can pay for the command (its stop does nothing), else, or
 * with no `port`, one started in this process on a free port, so commands run
 * at once never collide on a port.
 */
async function serveWallet(port: number | undefined, target: PayingTarget, wallet: string | undefined, progress: Spinner, sdkWarnings: CallSdkWarnings, signal: AbortSignal | undefined): Promise<ServedWallet> {
  await assertCanServe(target, signal);
  const { network, root, host, endpoints } = target;
  const { reuseServeOrStartAnother, startServe } = await import('./serve-manager.ts');
  const handle = await (port === undefined ? startServe : reuseServeOrStartAnother)({
    root,
    host,
    port: port ?? 0,
    network,
    endpoints,
    wallet,
    onMessage: (msg) => progress.update(msg),
    dustWaitMs: OWN_COMMAND_DUST_WAIT_MS,
    sdkWarnings,
    signal,
  });
  progress.stop('mn serve ready (port ' + handle.port + ')');
  return { port: handle.port, contractKeys: handle.contractKeys, stop: () => handle.stop() };
}

/**
 * The command's wallet in this process, as a session: the same DApp connector
 * mn serve runs, its handlers called directly, so no port is taken and no
 * server that is running already is reused. Closing it reverts what it
 * balanced but never submitted.
 */
async function connectWallet(target: PayingTarget, wallet: string | undefined, progress: Spinner, sdkWarnings: CallSdkWarnings, signal: AbortSignal | undefined, options: ConnectOptions = {}): Promise<WalletSession> {
  await assertCanServe(target, signal);
  const { network, root, host, endpoints } = target;
  const { openConnector } = await import('./serve-manager.ts');
  const engine = await host.engines.load(sdkSetOf(network, root));
  const open = () => openConnector({ root, host, network, endpoints, wallet, onMessage: (msg) => progress.update(msg), dustWaitMs: OWN_COMMAND_DUST_WAIT_MS, sdkWarnings, forceShielded: options.shielded, signal });
  return sessionOver(network, await open(), (tx, stage) => engine.ledger.readTransaction(tx, stage), { reopen: open, onMessage: (msg) => progress.update(msg) }, { node: target.networkConfig.node, signal });
}

/** The payer whose served wallet is the mn serve on `port` when one there can pay for the command, else one it starts on a free port. */
export function servePayerAt(port: number): Payer {
  return {
    // The wallet mn serve pays from is mn's own: its balance is checked as mn keeps it.
    assertCanPay: assertWalletCanPay,
    serve: (target, wallet, progress, sdkWarnings, signal) => serveWallet(port, target, wallet, progress, sdkWarnings, signal),
    connect: connectWallet,
  };
}

/** mn's own payer: an mn serve on the default port that can pay for the command, else one on a free port. */
export const servePayer: Payer = servePayerAt(DEFAULT_SERVE_PORT);

/**
 * The payer whose served wallet is always one it starts on a free port, never
 * a running mn serve: what mn serve's own tool calls pay with. The owner
 * approved the call already, and a running serve (mn serve itself among them)
 * would ask its owner again for each request the call makes.
 */
export const ownServePayer: Payer = {
  assertCanPay: assertWalletCanPay,
  serve: (target, wallet, progress, sdkWarnings, signal) => serveWallet(undefined, target, wallet, progress, sdkWarnings, signal),
  connect: connectWallet,
};
