// A transaction whose submit message is over the node's limit: a hosted node
// (Demeter's, 512 KiB) closes its WebSocket with 1009 and never reads it. mn
// says so at once, with the sizes and what to do, and that nothing was
// submitted; it doesn't wait for a transaction the node never took. Submitted
// through the wallet SDK's own submission service, to a local node that
// refuses as the hosted one does.

import { afterEach, describe, expect, it } from 'vitest';
import * as ledger from '@midnightntwrk/ledger-v9';
import { classifyError, TransactionTooLargeError } from '@kuiralabs/midnight-cli-core';
import { coreCodes } from '@kuiralabs/midnight-cli-core/commands';
import { submissionOnDemand } from '../facade.ts';
import { submitMessageBytes, submitSettled } from '../submit-settled.ts';
import { transactionIdOf } from '../transfer.ts';
import { buildTx, pay } from '../../../../test-support/ledger-tx.ts';
import { startLocalIndexer, type LocalIndexer } from '../../../../test-support/local-indexer.ts';
import { startStandInNode, type StandInNode } from '../../../../test-support/stand-in-node.ts';
import { answer } from '../../../../test-support/fixtures/tx-status.ts';
import { codeRegistry } from '../../../../test-support/core-codes.ts';

const DEMETER_LIMIT = 512 * 1024;

/** A sealed transaction paying `outputs` recipients, with a time to live ten minutes away, as mn builds one. */
function transactionPaying(outputs: number): ledger.FinalizedTransaction {
  const tx = buildTx({ guaranteed: { inputs: [], outputs: Array.from({ length: outputs }, (_, i) => pay(BigInt(i + 1))), signers: [] } }, new Date(Date.now() + 10 * 60_000));
  return tx.mockProve().bind() as unknown as ledger.FinalizedTransaction;
}

let node: StandInNode | undefined;
let indexer: LocalIndexer | undefined;
let submission: ReturnType<typeof submissionOnDemand> | undefined;
afterEach(async () => {
  await submission?.close();
  await node?.close();
  await indexer?.close();
  submission = undefined; node = undefined; indexer = undefined;
});

/** Submit `tx` to `node` as a command does (submitSettled over the SDK's submission service), with an indexer that never lists it. */
async function submitTo(standIn: StandInNode, tx: ledger.FinalizedTransaction, release: () => Promise<void>): Promise<string> {
  indexer = await startLocalIndexer(() => answer([]));
  submission = submissionOnDemand(new URL(standIn.url));
  const service = submission;
  return submitSettled((t) => service.submitTransaction(t as never, 'Finalized'), tx, { txId: transactionIdOf(tx), node: standIn.url, indexer: indexer.url, release });
}

describe('a submit over the node\'s message limit', () => {
  it('fails at once as TX_TOO_LARGE when the node closes its socket with 1009: the sizes, nothing submitted, what to do; its bookings released', async () => {
    node = await startStandInNode({ maxMessageBytes: DEMETER_LIMIT });
    const tx = transactionPaying(3_400);
    const txBytes = tx.serialize().length;
    // About the 49-recipient shielded transfer that met Demeter's limit (265 KB): over 512 KiB as hex.
    expect(2 * txBytes).toBeGreaterThan(DEMETER_LIMIT);
    let released = 0;
    const started = Date.now();
    const failure = await submitTo(node, tx, async () => { released++; }).then(() => undefined, (err: unknown) => err);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failure).toBeInstanceOf(TransactionTooLargeError);
    expect(submitMessageBytes(txBytes)).toBeGreaterThan(DEMETER_LIMIT);
    expect(failure).toMatchObject({ code: 'TX_TOO_LARGE', txBytes, messageBytes: submitMessageBytes(txBytes) });
    const { message } = failure as Error;
    expect(message).toContain('The node refused the message carrying the transaction as too large (its connection closed with code 1009, Message too big)');
    expect(message).toContain(`the transaction is ${txBytes.toLocaleString('en-US')} bytes, sent as hex in a message of about ${submitMessageBytes(txBytes).toLocaleString('en-US')} bytes. Nothing was submitted, and it can't land.`);
    expect(message).toContain('Split it into smaller transactions (fewer recipients or fewer coins in each), or use a node without that limit');
    expect(classifyError(failure as Error, codeRegistry(coreCodes))).toMatchObject({ errorCode: 'TX_TOO_LARGE', exitCode: 6 });
    expect(released).toBe(1);
    expect(node.submits).toEqual([]);
    expect(indexer!.requests).toEqual([]);
  }, 15_000);

  it('fails the same way when the node reads it and answers that the request is too big', async () => {
    node = await startStandInNode({ maxMessageBytes: DEMETER_LIMIT, refuse: 'rpc-error' });
    const tx = transactionPaying(3_400);
    const failure = await submitTo(node, tx, async () => {}).then(() => undefined, (err: unknown) => err);
    expect(failure).toBeInstanceOf(TransactionTooLargeError);
    expect((failure as Error).message).toContain('The node refused the message carrying the transaction as too large (its RPC answered -32007: Request is too big)');
    expect(indexer!.requests).toEqual([]);
  }, 15_000);

  it('says about how large the message is: within 64 bytes of the submit the node read', async () => {
    node = await startStandInNode({ maxMessageBytes: DEMETER_LIMIT });
    const tx = transactionPaying(100);
    // Under the limit, the node reads it and refuses it as invalid (1010): a refusal, not a size.
    const failure = await submitTo(node, tx, async () => {}).then(() => undefined, (err: unknown) => err);
    expect(failure).not.toBeInstanceOf(TransactionTooLargeError);
    expect(node.submits).toHaveLength(1);
    expect(Math.abs(submitMessageBytes(tx.serialize().length) - node.submits[0]!)).toBeLessThan(64);
  }, 15_000);
});
