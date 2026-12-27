// A submission the node answered without settling (wallet-sdk 2.0.1's
// Undetermined): mn waits for the transaction until it lands or its time to
// live has passed, and never builds another meanwhile. The rejections are the
// SDK's own errors, shaped as its node client and submission service make them;
// the indexer is a local one answering as a 4.4 indexer does.

import { afterEach, describe, expect, it } from 'vitest';
import { Brand, Effect } from 'effect';
import * as ledger from '@midnightntwrk/ledger-v9';
import { SubmissionError } from '@midnightntwrk/wallet-sdk/capabilities/submission';
import { NodeClientError } from '@midnightntwrk/wallet-sdk/node-client/effect';
import { classifyError, TransactionExpiredError, TransactionOutcomeUnknownError, TransactionRefusedError } from '@kuiralabs/midnight-cli-core';
import { coreCodes } from '@kuiralabs/midnight-cli-core/commands';
import { isUnsettledSubmission, settleUnsettledSubmission, submitSettled, transactionTtlOf } from '../submit-settled.ts';
import { startLocalIndexer, type LocalIndexer } from '../../../../test-support/local-indexer.ts';
import { IDENTIFIER, answer, regular } from '../../../../test-support/fixtures/tx-status.ts';
import { codeRegistry } from '../../../../test-support/core-codes.ts';

const CORE_CODES = codeRegistry(coreCodes);

type TxData = ConstructorParameters<typeof NodeClientError.SubmissionError>[0]['txData'];
const TX_DATA = Brand.nominal<TxData>()(new Uint8Array([0]));

/** What the SDK's promise rejects with when the node's author RPC answers `code` (a polkadot RpcError carries it as a number). */
async function rejectionWith(code: number, words: string): Promise<unknown> {
  const rpcError = Object.assign(new Error(`${code}: ${words}`), { code });
  const nodeError = new NodeClientError.SubmissionError({ message: 'Transaction submission failed', txData: TX_DATA, cause: rpcError });
  return Effect.runPromise(Effect.fail(new SubmissionError({ message: 'Transaction submission error', cause: nodeError }))).catch((err: unknown) => err);
}

let indexer: LocalIndexer | undefined;
afterEach(async () => { await indexer?.close(); indexer = undefined; });

describe('isUnsettledSubmission', () => {
  it('is a submission the pool neither refused nor took in a way that settles it: already imported (1013), temporarily banned (1012), other (1040)', async () => {
    expect(isUnsettledSubmission(await rejectionWith(1013, 'Transaction Already Imported'))).toBe(true);
    expect(isUnsettledSubmission(await rejectionWith(1012, 'Transaction is temporarily banned'))).toBe(true);
    expect(isUnsettledSubmission(await rejectionWith(1040, 'Unknown error'))).toBe(true);
  });

  it('is not a refusal that proves no block holds it (1010 invalid: a stale coin, a Dust double spend, a fee too low), nor anything not sent', async () => {
    expect(isUnsettledSubmission(await rejectionWith(1010, 'Invalid Transaction: Custom error: 115'))).toBe(false);
    expect(isUnsettledSubmission(new Error('Insufficient funds'))).toBe(false);
    expect(isUnsettledSubmission(undefined)).toBe(false);
  });
});

describe('transactionTtlOf', () => {
  it("reads a sealed transaction's time to live from its intent, and undefined from bytes that aren't one", () => {
    const ttl = new Date(Date.UTC(2027, 0, 1));
    const tx = ledger.Transaction.fromParts('undeployed', undefined, undefined, ledger.Intent.new(ttl)).mockProve().bind();
    expect(transactionTtlOf(tx)).toEqual(ttl);
    expect(transactionTtlOf({ serialize: () => new Uint8Array([1, 2, 3]) })).toBeUndefined();
  });
});

describe('settleUnsettledSubmission', () => {
  const soon = () => new Date(Date.now() + 200);

  it('returns the identifier once the indexer lists it, having said it waits, and releases nothing', async () => {
    let asked = 0;
    indexer = await startLocalIndexer(() => answer(++asked < 3 ? [] : [regular('SUCCESS')]));
    const said: string[] = [];
    let released = false;
    const txId = await settleUnsettledSubmission(await rejectionWith(1013, 'Transaction Already Imported'), {
      txId: IDENTIFIER, ttl: new Date(Date.now() + 60_000), indexer: indexer.url, pollMs: 10, onWaiting: (line) => said.push(line), release: async () => { released = true; },
    });
    expect(txId).toBe(IDENTIFIER);
    expect(asked).toBe(3);
    expect(released).toBe(false);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("The node didn't settle the transaction (1013: Transaction Already Imported): waiting for it to land");
  });

  it('reports one that landed and failed as TX_REJECTED', async () => {
    indexer = await startLocalIndexer(() => answer([regular('FAILURE')]));
    const settled = settleUnsettledSubmission(await rejectionWith(1040, 'Unknown error'), { txId: IDENTIFIER, ttl: soon(), indexer: indexer.url, pollMs: 10 });
    await expect(settled).rejects.toBeInstanceOf(TransactionRefusedError);
    await expect(settled).rejects.toMatchObject({ code: 'TX_REJECTED', message: expect.stringContaining('landed in block 1146592 and failed') });
  });

  it('reports one still not listed once its time to live (and the margin) has passed as TX_EXPIRED, and releases what it booked', async () => {
    indexer = await startLocalIndexer(() => answer([]));
    let released = false;
    const past = new Date(Date.now() - 61_000);
    const settled = settleUnsettledSubmission(await rejectionWith(1013, 'Transaction Already Imported'), { txId: IDENTIFIER, ttl: past, indexer: indexer.url, pollMs: 10, release: async () => { released = true; } });
    await expect(settled).rejects.toBeInstanceOf(TransactionExpiredError);
    expect(released).toBe(true);
    const err = await settled.then(() => { throw new Error("settled") }, (e: Error) => e);
    expect(err.message).toBe(`The node didn't settle the transaction (1013: Transaction Already Imported), and its time to live ended at ${past.toISOString()} without it in a block: it can no longer land, and nothing of it was spent. Build it and send it again.`);
    expect(classifyError(err, CORE_CODES)).toEqual({ exitCode: 6, errorCode: 'TX_EXPIRED' });
  });

  it('keeps asking an indexer that fails for a moment', async () => {
    let asked = 0;
    indexer = await startLocalIndexer(() => (++asked === 1 ? JSON.stringify({ errors: [{ message: 'busy' }] }) : answer([regular('SUCCESS')])));
    expect(await settleUnsettledSubmission(await rejectionWith(1013, 'Transaction Already Imported'), { txId: IDENTIFIER, ttl: new Date(Date.now() + 60_000), indexer: indexer.url, pollMs: 10 })).toBe(IDENTIFIER);
  });

  it("reports TX_OUTCOME_UNKNOWN, releasing nothing, when the wait is cancelled, the indexer never answered, or it can't wait at all", async () => {
    const rejection = await rejectionWith(1013, 'Transaction Already Imported');
    let released = false;
    const release = async () => { released = true; };

    indexer = await startLocalIndexer(() => answer([]));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const cancelled = await settleUnsettledSubmission(rejection, { txId: IDENTIFIER, ttl: new Date(Date.now() + 60_000), indexer: indexer.url, pollMs: 10, signal: controller.signal, release }).catch((e: Error) => e);
    expect(cancelled).toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(classifyError(cancelled as TransactionOutcomeUnknownError, CORE_CODES)).toEqual({ exitCode: 6, errorCode: 'TX_OUTCOME_UNKNOWN' });
    expect((cancelled as TransactionOutcomeUnknownError).message).toContain(`Check with: midnight tx status ${IDENTIFIER}`);
    expect((cancelled as TransactionOutcomeUnknownError).message).toContain("Don't send it again before that says it isn't on chain after its time to live");

    await indexer.close();
    indexer = await startLocalIndexer(() => JSON.stringify({ errors: [{ message: 'down' }] }));
    await expect(settleUnsettledSubmission(rejection, { txId: IDENTIFIER, ttl: new Date(Date.now() - 61_000), indexer: indexer.url, pollMs: 10, release })).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);

    await expect(settleUnsettledSubmission(rejection, { txId: undefined, ttl: soon(), indexer: indexer.url, release })).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
    expect(released).toBe(false);
  });
});

describe('submitSettled', () => {
  it('returns what the submission returns, and throws any other failure as it is', async () => {
    const tx = { serialize: () => new Uint8Array([0]) };
    expect(await submitSettled(async () => IDENTIFIER, tx, { txId: IDENTIFIER })).toBe(IDENTIFIER);
    const refused = await rejectionWith(1010, 'Invalid Transaction: Custom error: 115');
    await expect(submitSettled(() => Promise.reject(refused), tx, { txId: IDENTIFIER })).rejects.toBe(refused);
  });

  it('waits for a submission the node did not settle, reading its time to live from the transaction', async () => {
    indexer = await startLocalIndexer(() => answer([regular('SUCCESS')]));
    const tx = ledger.Transaction.fromParts('undeployed', undefined, undefined, ledger.Intent.new(new Date(Date.now() + 60_000))).mockProve().bind();
    const unsettled = await rejectionWith(1013, 'Transaction Already Imported');
    expect(await submitSettled(() => Promise.reject(unsettled), tx, { txId: IDENTIFIER, indexer: indexer.url })).toBe(IDENTIFIER);
  });
});
