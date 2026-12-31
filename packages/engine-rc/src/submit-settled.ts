// A submission the node answered without settling. wallet-sdk 2.0.1 tells a
// failed submission that proves the transaction is in no block (refused by the
// pool, invalid, never sent) from one that doesn't (already in the pool, seen
// recently, dropped for the pool's limits, no reason), and keeps what the
// latter booked: it may still land. Building another then would pay with other
// coins, and pay twice if the first lands. So mn waits for the transaction
// until it is on chain or its time to live has passed, when it can no longer
// land.
//
// A node that refuses the message carrying the submit as too large (a hosted
// node's WebSocket closing with 1009) never read the transaction: the SDK
// can't tell that from a dropped connection, but mn can, so that one fails at
// once as TransactionTooLargeError, its bookings released.

import { classifySubmissionFailure } from '@midnightntwrk/wallet-sdk/capabilities/submission';
import * as ledger from '@midnightntwrk/ledger-v9';
import { CancelledError, sleep, TransactionExpiredError, TransactionOutcomeUnknownError, TransactionRefusedError, TransactionTooLargeError } from '@kuiralabs/midnight-cli-core';
import { nodeRefusalOf, oversizedSubmissionOf, submitWithin } from '@kuiralabs/midnight-cli-core/engine';
import { fetchTransactionStatus, type TransactionStatus } from '@kuiralabs/midnight-chain';

/** How long past a transaction's time to live mn still looks for it: a block made just before then reaches the indexer once it is final. */
export const SETTLE_MARGIN_MS = 60_000;

/** How often the indexer is asked for the transaction while waiting. */
const SETTLE_POLL_MS = 3_000;

/** Where a FiberFailure (what an SDK promise rejects with) keeps the failure it ran into. */
const FIBER_FAILURE_CAUSE = Symbol.for('effect/Runtime/FiberFailure/Cause');

/** Whether the rejection is the SDK's SubmissionError, bare or inside the FiberFailure: the transaction was handed to the node. */
function isSubmissionRejection(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as Record<PropertyKey, unknown>;
  if (e._tag === 'SubmissionError') return true;
  const failure = e[FIBER_FAILURE_CAUSE] as { _tag?: string; error?: { _tag?: unknown } } | undefined;
  return failure?._tag === 'Fail' && failure.error?._tag === 'SubmissionError';
}

/** Whether the node answered the submission without settling whether a block holds the transaction (the SDK's Undetermined). */
export function isUnsettledSubmission(err: unknown): boolean {
  return isSubmissionRejection(err) && classifySubmissionFailure(err)._tag === 'Undetermined';
}

/** The latest time to live among a transaction's intents; undefined when it has none or can't be read. */
export function transactionTtlOf(tx: { serialize(): Uint8Array }): Date | undefined {
  try {
    const intents = ledger.Transaction.deserialize('signature', 'proof', 'binding', tx.serialize()).intents;
    const ttls = intents === undefined ? [] : [...intents.values()].map((intent) => intent.ttl.getTime());
    return ttls.length === 0 ? undefined : new Date(Math.max(...ttls));
  } catch {
    return undefined;
  }
}

export interface SettleOptions {
  /** The transaction's identifier, for the indexer and `midnight tx status`. */
  readonly txId: string | undefined;
  /** Its time to live: past it (and SETTLE_MARGIN_MS), a transaction not on chain never will be. */
  readonly ttl: Date | undefined;
  /** The indexer's GraphQL URL (HTTP), asked for the transaction. */
  readonly indexer: string | undefined;
  readonly signal?: AbortSignal;
  /** Told once, when the wait starts. */
  readonly onWaiting?: (line: string) => void;
  /** Releases what the transaction booked once it can no longer land. */
  readonly release?: () => Promise<void>;
  /** How often the indexer is asked (SETTLE_POLL_MS when not given). */
  readonly pollMs?: number;
}

/**
 * What a submission that the node answered without settling (`rejection`)
 * came to: the transaction's identifier when it landed; TransactionRefusedError
 * when it landed and failed; TransactionExpiredError (its bookings released)
 * when its time to live passed without it; TransactionOutcomeUnknownError when
 * the wait ended first (cancelled, the indexer out of reach) or it can't wait
 * (no identifier, time to live or indexer).
 */
export async function settleUnsettledSubmission(rejection: unknown, options: SettleOptions): Promise<string> {
  const reason = nodeRefusalOf(rejection) ?? 'it gave no reason';
  const { txId, ttl, indexer, signal } = options;
  if (txId === undefined || ttl === undefined || indexer === undefined) throw new TransactionOutcomeUnknownError(reason, txId, ttl, { cause: rejection });
  options.onWaiting?.(`The node didn't settle the transaction (${reason}): waiting for it to land, at most until its time to live ends (${ttl.toISOString()}), before sending anything again...`);
  const deadline = ttl.getTime() + SETTLE_MARGIN_MS;
  // The indexer's last answer, and whether one came once the deadline had passed: only that proves it can't land.
  let status: TransactionStatus | undefined;
  let lastFailure: unknown;
  for (;;) {
    const askedAt = Date.now();
    try {
      status = await fetchTransactionStatus(indexer, { identifier: txId }, signal);
      lastFailure = undefined;
    } catch (err) {
      if (err instanceof CancelledError) throw new TransactionOutcomeUnknownError(reason, txId, ttl, { cause: rejection });
      // An indexer that doesn't answer for a moment is asked again; one that never did leaves the outcome open.
      status = undefined;
      lastFailure = err;
    }
    if (status?.state === 'final' || askedAt >= deadline) break;
    try {
      await sleep(Math.min(options.pollMs ?? SETTLE_POLL_MS, Math.max(0, deadline - Date.now())), signal);
    } catch {
      throw new TransactionOutcomeUnknownError(reason, txId, ttl, { cause: rejection });
    }
  }
  if (status === undefined) throw new TransactionOutcomeUnknownError(reason, txId, ttl, { cause: lastFailure });
  if (status.state === 'final') {
    if (status.kind === 'regular' && status.result === 'FAILURE') throw new TransactionRefusedError(`it landed in block ${status.block.height} and failed`, { cause: rejection });
    return txId;
  }
  try { await options.release?.(); } catch { /* best-effort: at its time to live the wallets' own sweeps release it too */ }
  throw new TransactionExpiredError(reason, txId, ttl, { cause: rejection });
}

/**
 * About how many bytes the JSON-RPC message that submits a transaction of
 * `txBytes` bytes takes: the transaction as hex inside the extrinsic that
 * carries it, and the request around it.
 */
export function submitMessageBytes(txBytes: number): number {
  const SUBMIT_REQUEST_BYTES = 100;
  const EXTRINSIC_HEADER_BYTES = 10;
  return 2 * (txBytes + EXTRINSIC_HEADER_BYTES) + SUBMIT_REQUEST_BYTES;
}

/**
 * Submit `tx` through the facade, bounded as submitWithin bounds it, and see a
 * submission the node answered without settling through to its outcome
 * (settleUnsettledSubmission). A submit whose message the node refused as too
 * large is a TransactionTooLargeError, what it booked released. Any other
 * failure is thrown as it is.
 */
export async function submitSettled<T extends { serialize(): Uint8Array }>(
  submit: (tx: T) => Promise<unknown>,
  tx: T,
  endpoints: { node?: string; indexer?: string; txId: string | undefined; release?: () => Promise<void> },
  options: { signal?: AbortSignal; onWaiting?: (line: string) => void } = {},
): Promise<string> {
  try {
    return String(await submitWithin(submit(tx), { txId: endpoints.txId, node: endpoints.node, signal: options.signal }));
  } catch (err) {
    const tooLarge = oversizedSubmissionOf(err);
    if (tooLarge !== undefined) {
      try { await endpoints.release?.(); } catch { /* best-effort: at its time to live the wallets' own sweeps release it too */ }
      const txBytes = tx.serialize().length;
      throw new TransactionTooLargeError(tooLarge, txBytes, submitMessageBytes(txBytes), { cause: err });
    }
    if (!isUnsettledSubmission(err)) throw err;
    return await settleUnsettledSubmission(err, {
      txId: endpoints.txId, ttl: transactionTtlOf(tx), indexer: endpoints.indexer, signal: options.signal, onWaiting: options.onWaiting, release: endpoints.release,
    });
  }
}
