// The rc engine's wallet, as the rest of mn uses it: each operation runs the
// SDK's wallet (the facade) or mn's readers and hands back mn's own types.
// The flows are the ones the commands, the test preparation and mn serve ran
// themselves before the SDK moved behind the engine.

import { deriveUnshieldedAddress } from './derive-address.ts';
import { assertSpendsNoOfferCoin, type DAppConnector, type EngineWallet, type OpenedConnector, type PrepWallet, type ServedWalletSession, type ShieldedTransferParams, reportingEngineErrors, getNetworkId, bindCachesToIndexer, describeIndexerChange, saveWalletCache, DUST_SHORT_WAIT_MS, payWhenDustCovers, proveWithin, MAX_RETRY_ATTEMPTS, PROOF_TIMEOUT_MS, DUST_DOUBLE_SPEND_RETRIES, isDroppedFromPool, isDustDoubleSpendRefusal, isFeeShortRefusal, repriceAfterFeeRefusal, repricingStatus, resetFeeMargin } from '@kuiralabs/midnight-cli-core/engine';
import { readOpenOffers, InsufficientBalanceError, throwIfCancelled, walletDustLock, walletDustLockFile, DustDoubleSpentError, RERUN_DOUBLE_SPENT_STATUS, RERUN_INVALIDATED_STATUS, TransactionExpiredError, TransactionInvalidatedError, TransactionOutcomeUnknownError, TransactionTooLargeError, provingLine, sayWhileRunning } from '@kuiralabs/midnight-cli-core';
import { trackElapsed } from '@kuiralabs/midnight-cli-core/ui';
import { spentNullifiers } from './offer-reader.ts';
import * as ledger from '@midnightntwrk/ledger-v9';
import * as rx from 'rxjs';
import { MidnightBech32m } from '@midnightntwrk/wallet-sdk/address-format';
import { assertLedgerSupported } from '@kuiralabs/midnight-chain';
import { decodeShieldedAddress } from './addresses.ts';
import { hasDustAvailable, isFacadeSynced, type FacadeBundle, quickSync, startAndSyncFacade, stopFacade, waitForDustAvailable } from './facade.ts';
import { refusedFeeCheck } from './fee-refusal.ts';
import { awaitDustSpendSeen, pendingDustNonces } from './dust-spend-seen.ts';
import { ensureDust, executeTransfer, transactionIdOf } from './transfer.ts';
import { submitSettled } from './submit-settled.ts';
import { airdropNight } from './airdrop.ts';
import { registerDust } from './dust-register.ts';
import { exportDustSnapshot } from './dust-export.ts';
import type { WalletDataRepository } from './wallet-data-repository.ts';
import { createDAppConnector, OWN_COMMAND_APPROVALS } from './dapp-connector.ts';

const HOUR_MS = 60 * 60 * 1000;

async function shieldedTransfer(repo: WalletDataRepository, params: ShieldedTransferParams): Promise<string> {
  const { seed, root, notice, network, networkConfig, progress, signal } = params;
  const networkId = getNetworkId(networkConfig.networkId);
  // NIGHT unless the caller names another shielded token; every recipient is paid the same one.
  const token = params.token ?? ledger.unshieldedToken().raw;
  // One output each, in this order: the recipient, then the extra ones.
  const payments = [{ address: params.recipient, amount: params.amount }, ...(params.extraRecipients ?? [])]
    .map(({ address, amount }) => ({ type: token, amount, receiverAddress: decodeShieldedAddress(address, network) }));
  const total = payments.reduce((sum, payment) => sum + payment.amount, 0n);

  return repo.withFacade(
    seed,
    networkConfig,
    async ({ bundle, state }) => {
      params.onSenderShieldedAddress?.(MidnightBech32m.encode(networkId, state.shielded.address).asString());

      const shieldedBalance = state.shielded.balances[token] ?? 0n;
      if (shieldedBalance < total) {
        throw new InsufficientBalanceError(params.insufficient(shieldedBalance));
      }

      progress.update('Checking dust...');
      await ensureDust(bundle, (status: string) => progress.update(status), undefined, signal, { networkId: networkConfig.networkId, retry: 'the transfer' }, repo.waiting);

      throwIfCancelled(signal);

      const buildAndProveShielded = async () => {
        progress.update('Building shielded transaction...');
        const build = () => bundle.facade.transferTransaction(
          [{
            type: 'shielded' as const,
            outputs: payments,
          }],
          { ttl: new Date(Date.now() + HOUR_MS) },
        );
        const recipe = params.waitForDustToCover
          ? await payWhenDustCovers(build, state.dust, { maxWaitMs: DUST_SHORT_WAIT_MS, onStatus: (status) => progress.update(status), signal, say: repo.waiting })
          : await build();

        progress.update('Signing...');
        const signed = await bundle.facade.signRecipe(recipe, bundle.keystore.signDataAsync);

        progress.update('Generating ZK proof (this may take a few minutes)...');
        // Cancelled while proving, the call stops at once: nothing was sent.
        const finalized = await sayWhileRunning(proveWithin(bundle.facade.finalizeRecipe(signed), PROOF_TIMEOUT_MS, signal, {
          proofServer: bundle.proofServerUrl,
          onTick: (elapsedMs) => progress.update(`Generating ZK proof... ${Math.floor(elapsedMs / 1000)} s (this may take a few minutes)`),
        }), provingLine, repo.waiting);
        throwIfCancelled(signal);

        // Spending an open swap offer's coins would cancel it: refused.
        const open = readOpenOffers(root, network, deriveUnshieldedAddress(seed, network));
        if (open.length > 0) {
          try {
            assertSpendsNoOfferCoin(open, spentNullifiers(Buffer.from(finalized.serialize()).toString('hex')));
          } catch (err) {
            try { await bundle.facade.revert(finalized); } catch { /* best-effort */ }
            throw err;
          }
        }

        return finalized;
      };

      const submitShielded = async (finalized: Awaited<ReturnType<typeof bundle.facade.finalizeRecipe>>) => {
        // facade.submitTransaction blocks until the chain finalizes the block
        // (typically 12 to 30s on hosted networks, ~6 to 12s on localnet).
        // trackElapsed updates the spinner once a second so users see the wait
        // is alive, not stuck.
        const txId = await trackElapsed(
          progress,
          'Submitting and waiting for finalization (typically 12 to 30s)...',
          // Bounded: against a node that went away the SDK's submit never returns.
          submitSettled((tx) => bundle.facade.submitTransaction(tx), finalized, { txId: transactionIdOf(finalized), node: bundle.nodeUrl, indexer: bundle.indexerHttpUrl, release: () => bundle.facade.revert(finalized) }, { signal, onWaiting: (line) => progress.update(line) }),
        );
        return String(txId);
      };

      // From balancing to submit this wallet's Dust is held from another mn's payments. A fee the node refuses as
      // too low is priced again with a larger margin while the Dust covers it; Dust or a coin another transaction of
      // the wallet's spent first (refused as 196, or dropped from the node's pool) is paid with again from what is
      // still free, at most DUST_DOUBLE_SPEND_RETRIES times.
      const dustLock = walletDustLock(walletDustLockFile(root, network, deriveUnshieldedAddress(seed, network)));
      let doubleSpends = 0;
      let expiredRebuilds = 0;
      try {
        for (;;) {
          await dustLock.hold({ notice, progress: (line) => progress.update(line) }, signal);
          try {
            const finalized = await buildAndProveShielded();
            // The Dust coins it pays with, by nonce: a rebuild waits until the wallet saw them spent.
            const paidWith = pendingDustNonces(await rx.firstValueFrom(bundle.facade.state()));
            try {
              return await submitShielded(finalized);
            } catch (err) {
              // The node didn't settle it: one that may still land is never built again (it would pay twice); one whose
              // time to live passed without it can no longer land, and is built again. One whose message the node refused
              // as too large would be refused again.
              if (err instanceof TransactionOutcomeUnknownError || err instanceof TransactionTooLargeError) throw err;
              if (err instanceof TransactionExpiredError) {
                if (expiredRebuilds++ >= MAX_RETRY_ATTEMPTS) throw err;
                await quickSync(bundle, 'lite');
                continue;
              }
              const dropped = isDroppedFromPool(err);
              if (dropped || isDustDoubleSpendRefusal(err)) {
                if (doubleSpends++ >= DUST_DOUBLE_SPEND_RETRIES) {
                  throw dropped ? new TransactionInvalidatedError(DUST_DOUBLE_SPEND_RETRIES, { cause: err }) : new DustDoubleSpentError(DUST_DOUBLE_SPEND_RETRIES, { cause: err });
                }
                progress.update(dropped ? RERUN_INVALIDATED_STATUS : RERUN_DOUBLE_SPENT_STATUS);
                // Built again before the wallet has seen the other's spend, it would pay with the same Dust.
                await awaitDustSpendSeen(bundle.facade.state(), paidWith, { signal });
                await quickSync(bundle, 'lite');
                continue;
              }
              if (!isFeeShortRefusal(err)) throw err;
              const step = await repriceAfterFeeRefusal(bundle.feePricing, async () => refusedFeeCheck(bundle.facade, finalized, await quickSync(bundle, 'lite')), err);
              if (step.kind === 'dust-short') throw err;
              progress.update(repricingStatus(step));
            }
          } finally {
            dustLock.release();
          }
        }
      } finally {
        resetFeeMargin(bundle.feePricing);
      }
    },
    {
      root,
      notice,
      syncMode: 'full',
      log: params.log,
      requireStrictSync: true,
      signal,
      onStatus: params.onStatus,
      onSyncProgress: params.onSyncProgress,
      onSyncDetail: params.onSyncDetail,
    },
  );
}

/**
 * The wallet a test's preparation checks and pays with, synced quickly (no
 * shielded sync): built as mn serve's is, on the Dust and shielded checkpoints
 * read first, so on a chain that forked from ledger 8 all three of its wallets
 * start past the fork.
 */
async function syncedPrepWallet(repo: WalletDataRepository, wallet: PrepWallet, reportSync: boolean, beforeSync?: () => void) {
  bindCachesToIndexer(wallet.network, wallet.networkConfig.indexerWS, wallet.root);
  const bundle = await repo.primedFacade(wallet.seed, wallet.networkConfig, { root: wallet.root, notice: wallet.notice, signal: wallet.signal, onStatus: wallet.onMessage });
  try {
    beforeSync?.();
    const state = await startAndSyncFacade(bundle, {
      waiting: repo.waiting,
      syncMode: 'lite',
      signal: wallet.signal,
      ...(reportSync
        ? {
          onProgress: (applied: number, highest: number) => {
            if (highest > 0) {
              const pct = Math.min(Math.round((applied / highest) * 100), 100);
              wallet.onMessage(`Syncing wallet... ${pct}%`);
            }
          },
          onSyncDetail: (detail: string) => wallet.onMessage(`Syncing wallet... (${detail})`),
        }
        : {}),
    });
    // Its wallets past the fork, or why not: a test wallet registers Dust and pays with this facade.
    await repo.awaitPastFork(bundle, { onStatus: wallet.onMessage, signal: wallet.signal });
    return { bundle, state: await rx.firstValueFrom(bundle.facade.state()) };
  } catch (err) {
    try { await stopFacade(bundle); } catch { /* best-effort */ }
    throw err;
  }
}

async function prepNightBalance(repo: WalletDataRepository, wallet: PrepWallet): Promise<bigint> {
  const { bundle, state } = await syncedPrepWallet(repo, wallet, true);
  try {
    const balance = state.unshielded.balances[ledger.unshieldedToken().raw] ?? 0n;
    if (balance > 0n) {
      try { await saveWalletCache(wallet.address, wallet.network, bundle.facade, wallet.root); } catch { /* best-effort */ }
    }
    return balance;
  } finally {
    try { await stopFacade(bundle); } catch { /* best-effort */ }
  }
}

async function prepDust(repo: WalletDataRepository, wallet: PrepWallet, waitMs: number): Promise<{ alreadyAvailable: boolean; dustAvailable: boolean }> {
  const { bundle } = await syncedPrepWallet(repo, wallet, false, () => wallet.onMessage('Syncing wallet...'));
  try {
    // Register dust (auto-registers UTXOs if needed, no-op if already available)
    wallet.onMessage('Ensuring dust...');
    const result = await ensureDust(bundle, (status) => wallet.onMessage(`Dust: ${status}`), undefined, undefined, undefined, repo.waiting);
    if (result.alreadyAvailable) {
      wallet.onMessage('Dust already available');
      try { await saveWalletCache(wallet.address, wallet.network, bundle.facade, wallet.root); } catch { /* best-effort */ }
      return { alreadyAvailable: true, dustAvailable: true };
    }

    // Dust was just registered: wait for coins to actually appear on chain.
    // This must use the same facade to get real-time state updates.
    wallet.onMessage('Dust registered. Waiting for coins to become available...');
    const dustAvailable = hasDustAvailable(await waitForDustAvailable(bundle, waitMs, wallet.signal));
    if (dustAvailable) {
      wallet.onMessage('Dust is available');
      try { await saveWalletCache(wallet.address, wallet.network, bundle.facade, wallet.root); } catch { /* best-effort */ }
    }
    return { alreadyAvailable: false, dustAvailable };
  } finally {
    try { await stopFacade(bundle); } catch { /* best-effort */ }
  }
}

async function openConnector(repo: WalletDataRepository, options: Parameters<EngineWallet['openConnector']>[0]): Promise<OpenedConnector> {
  const { seed, root, notice, waiting, network, networkConfig, address, syncMode, signal, onMessage } = options;
  // On a ledger-8 chain the SDK's sync would retry forever.
  await assertLedgerSupported(network, networkConfig, undefined, signal);
  // A failure before the connector is handed back stops what was started, so
  // the facade doesn't keep syncing.
  let bundle: FacadeBundle | undefined;
  let connector: DAppConnector;
  try {
    // Build & sync facade
    onMessage('Building wallet facade...');
    const indexerChange = bindCachesToIndexer(network, networkConfig.indexerWS, root);
    if (indexerChange) onMessage(describeIndexerChange(network, indexerChange));
    // As the repository's own borrowers do: warm the Dust and shielded
    // checkpoints, then restore from them when there is no saved wallet,
    // instead of the SDK replaying the chain's whole history.
    const built = await repo.primedFacade(seed, networkConfig, { root, notice, signal, onStatus: onMessage });
    bundle = built;

    onMessage('Syncing wallet...');
    await startAndSyncFacade(built, {
      waiting: repo.waiting,
      syncMode,
      signal,
      onProgress: (applied, highest) => {
        if (highest > 0) {
          const pct = Math.min(Math.round((applied / highest) * 100), 100);
          onMessage(`Syncing wallet... ${pct}%`);
        }
      },
    });
    onMessage('Wallet synced');
    // Every request this connector takes builds a transaction: its wallets past the fork first, or why not.
    await repo.awaitPastFork(built, { onStatus: onMessage, signal });

    // Wait for dust
    onMessage('Waiting for dust...');
    const syncedState = await waitForDustAvailable(built, undefined, signal);
    onMessage('Dust ready');

    // Save cache after sync
    try { await saveWalletCache(address, network, built.facade, root); } catch { /* best-effort */ }

    // Create DApp Connector — approve-all mode for tests
    connector = createDAppConnector({
      bundle: built,
      networkConfig,
      approvalOptions: OWN_COMMAND_APPROVALS,
      notice,
      waiting,
      // Reads answer from the state this sync ended on, and from every later
      // one that is synced by the rule the sync used.
      initialState: syncedState,
      isCurrent: (state) => isFacadeSynced(state, syncMode, built.emptyStreams),
      dustWaitMs: options.dustWaitMs,
      openOffers: () => readOpenOffers(root, network, address),
      dustLock: walletDustLock(walletDustLockFile(root, network, address)),
      callbacks: {
        onPhaseStart: (_connId, _method, phase) => {
          onMessage(`${phase}...`);
        },
        onPhaseComplete: (_connId, _method, phase, durationMs) => {
          onMessage(`${phase} ${Math.round(durationMs)}ms`);
        },
      },
    });
  } catch (err) {
    if (bundle !== undefined) { try { await stopFacade(bundle); } catch { /* best-effort */ } }
    throw err;
  }
  const started = bundle;
  return {
    connector,
    async stop() {
      connector.dispose();
      try { await stopFacade(started); } catch { /* best-effort */ }
    },
  };
}

function serveWallet<T>(repo: WalletDataRepository, options: Parameters<EngineWallet['serveWallet']>[0], serve: (session: ServedWalletSession) => Promise<T>): Promise<T> {
  const { seed, root, notice, waiting, networkConfig, network, address, syncMode } = options;
  // The repository owns validating the caches, priming Dust, building the
  // facade, syncing (with retries) and stopping it. Its save is skipped: mn
  // serve saves only when no transaction is pending, since the SDK drops
  // pending Dust on serialization and would persist dust=0.
  return repo.withFacade(seed, networkConfig, async ({ bundle }) => {
    let lastState: Awaited<ReturnType<typeof waitForDustAvailable>> | undefined;
    const session: ServedWalletSession = {
      async waitForDust() {
        lastState = await waitForDustAvailable(bundle);
        return hasDustAvailable(lastState);
      },
      async saveState() {
        try { await saveWalletCache(address, network, bundle.facade, root); } catch { /* best-effort */ }
      },
      connect: ({ approvalOptions, feeLimits, callbacks }) => createDAppConnector({
        bundle,
        networkConfig,
        approvalOptions,
        notice,
        waiting,
        feeLimits,
        callbacks,
        // Reads answer from the state this sync ended on, and from every later
        // one that is synced by the rule the sync used.
        initialState: lastState,
        isCurrent: (state) => isFacadeSynced(state, syncMode, bundle.emptyStreams),
        openOffers: () => readOpenOffers(root, network, address),
        dustLock: walletDustLock(walletDustLockFile(root, network, address)),
      }),
    };
    return serve(session);
  }, {
    root,
    notice,
    syncMode,
    // serve accepts write requests from dApps — must be strictly synced.
    requireStrictSync: true,
    skipAutoSave: true,
    // mn serve starts with its wallets still crossing the fork: they cross in the background, and its connector refuses a request until they have.
    waitForFork: false,
    signal: options.signal,
    log: options.log,
    onStatus: options.onStatus,
    onSyncProgress: options.onSyncProgress,
    onSyncDetail: options.onSyncDetail,
  });
}

/**
 * The wallet of an engine whose repository (its caches) is `repo`. Its
 * operations report the SDK's and the node's failures as the engine
 * contract's typed errors, each carrying its code.
 */
export function createRcWallet(repo: WalletDataRepository): EngineWallet {
  return reportingEngineErrors<EngineWallet>({
    unshieldedBalance: (address, networkConfig, options) => repo.unshielded(address, networkConfig, options),
    async dustBalance(seed, networkConfig, options) {
      const { state: _state, ...balance } = await repo.dust(seed, networkConfig, options);
      return balance;
    },
    transfer: (params) => executeTransfer(repo, params),
    airdrop: (params) => airdropNight(repo, params),
    shieldedTransfer: (params) => shieldedTransfer(repo, params),
    registerDust: (seed, networkConfig, options) => registerDust(repo, seed, networkConfig, options),
    exportDust: (seed, network, networkConfig, options) => exportDustSnapshot(seed, network, networkConfig, { ...options, repository: repo }),
    prepNightBalance: (wallet) => prepNightBalance(repo, wallet),
    prepDust: (wallet, waitMs) => prepDust(repo, wallet, waitMs),
    openConnector: (options) => openConnector(repo, options),
    serveWallet: (options, serve) => serveWallet(repo, options, serve),
  });
}
