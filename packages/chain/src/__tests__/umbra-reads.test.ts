// Reads from an UmbraDB module API, against its answers recorded from preprod
// (test-support/fixtures/umbra-preprod.ts) served by a local HTTP server.

import { afterEach, describe, expect, it } from 'vitest';
import { CancelledError, EndpointLimitError, NATIVE_TOKEN_TYPE } from '@kuiralabs/midnight-cli-core';
import { IndexerQueryError, IndexerUnreachableError } from '../lib/indexer-graphql.ts';
import { fetchUmbraContractState, fetchUmbraProtocolVersion, fetchUmbraTransactionStatus, fetchUmbraUnshieldedBalance, isUmbraContractDeployed, UMBRA_ROUTES } from '../lib/umbra-reads.ts';
import { fetchTransactionStatusFrom } from '../lib/tx-status.ts';
import { fetchUnshieldedBalance } from '../lib/balance-subscription.ts';
import { receiptOf } from '../lib/tx-receipt.ts';
import { assertEndpointsReachable, endpointsOf } from '../lib/endpoint-check.ts';
import { startLocalUmbra, type LocalUmbra, type UmbraAnswer } from '../../../../test-support/local-umbra.ts';
import { closedPort } from '../../../../test-support/closed-port.ts';

const closedPortUrl = async (scheme: 'http' | 'ws'): Promise<string> => `${scheme}://127.0.0.1:${await closedPort()}`;
import {
  UMBRA_ADDRESS, UMBRA_BAD_ADDRESS, UMBRA_CONTRACT, UMBRA_DEPLOY, UMBRA_HEAD, UMBRA_NO_DEPLOY, UMBRA_NO_STATE, UMBRA_NO_TRANSACTION,
  UMBRA_OUTPUT_PAGES, UMBRA_OUTPUTS, UMBRA_STATE_HEX, UMBRA_TRANSACTION, UMBRA_TRANSFER_IDENTIFIER,
} from '../../../../test-support/fixtures/umbra-preprod.ts';

let umbra: LocalUmbra | undefined;
afterEach(async () => { await umbra?.close(); umbra = undefined; });

const serve = async (respond: (path: string, query: Record<string, string>) => UmbraAnswer): Promise<LocalUmbra> => (umbra = await startLocalUmbra(respond));

const TX = UMBRA_TRANSACTION.transactions[0]!;

describe('fetchUmbraTransactionStatus', () => {
  it('asks by identifier as 0x hex and gives the transaction as the indexer would, bare hex and without a fee', async () => {
    const u = await serve(() => ({ body: UMBRA_TRANSACTION }));
    const status = await fetchUmbraTransactionStatus(u.url, { identifier: UMBRA_TRANSFER_IDENTIFIER });
    expect(u.requests).toEqual([{ path: UMBRA_ROUTES.transaction, query: { identifier: `0x${UMBRA_TRANSFER_IDENTIFIER}` }, accept: 'application/json' }]);
    expect(status).toEqual({
      state: 'final',
      kind: 'regular',
      hash: '048889223cf7012eecb282e7bab322fd2023b39818c29d6127cc7aa6a3644120',
      identifiers: TX.identifiers.map((id) => id.slice(2)),
      result: 'SUCCESS',
      block: { height: 4057391, hash: '64c23c769bb113f78cdfaa2978c7839bf2750883fc5097b2ace4a92d9274dc94', time: new Date('2026-12-30T22:21:54Z') },
    });
    expect(status).not.toHaveProperty('feeSpecks');
  });

  it('asks by hash when given a hash', async () => {
    const u = await serve(() => ({ body: UMBRA_NO_TRANSACTION }));
    await fetchUmbraTransactionStatus(u.url, { hash: 'ab'.repeat(32) });
    expect(u.requests[0]!.query).toEqual({ hash: `0x${'ab'.repeat(32)}` });
  });

  it('is not found when UmbraDB lists no transaction', async () => {
    await serve(() => ({ body: UMBRA_NO_TRANSACTION }));
    expect(await fetchUmbraTransactionStatus(umbra!.url, { hash: '00'.repeat(32) })).toEqual({ state: 'notFound' });
  });

  it('gives a partial success its segments, and a failure no segments', async () => {
    const partial = { transactions: [{ ...TX, outcome: 'partial', segments: [{ segment: 0, success: true }, { segment: 1, success: false }] }] };
    await serve(() => ({ body: partial }));
    expect(await fetchUmbraTransactionStatus(umbra!.url, { hash: '00'.repeat(32) })).toMatchObject({ result: 'PARTIAL_SUCCESS', segments: [{ id: 0, success: true }, { id: 1, success: false }] });
    await umbra!.close();
    await serve(() => ({ body: { transactions: [{ ...TX, outcome: 'failure' }] } }));
    const failed = await fetchUmbraTransactionStatus(umbra!.url, { hash: '00'.repeat(32) });
    expect(failed).toMatchObject({ state: 'final', result: 'FAILURE' });
    expect(failed).not.toHaveProperty('segments');
  });

  it('gives a system transaction its block and no identifiers', async () => {
    await serve(() => ({ body: { transactions: [{ ...TX, kind: 'system', outcome: null, segments: null, identifiers: null }] } }));
    expect(await fetchUmbraTransactionStatus(umbra!.url, { hash: '00'.repeat(32) })).toEqual({
      state: 'final', kind: 'system', hash: TX.hash.slice(2), identifiers: [],
      block: { height: 4057391, hash: TX.blockHash.slice(2), time: new Date(TX.blockTime) },
    });
  });
});

describe('fetchUmbraUnshieldedBalance', () => {
  it('folds the outputs as the indexer does: unspent by token, the transactions touching them, the registered native ones', async () => {
    await serve(() => ({ body: UMBRA_OUTPUTS }));
    const summary = await fetchUmbraUnshieldedBalance(umbra!.url, UMBRA_ADDRESS);
    // The indexer gave the same address 15400 NIGHT in 2 outputs over 6 transactions (mn balance on Blockfrost, 2026-12-30).
    expect(summary).toEqual({
      balances: new Map([[NATIVE_TOKEN_TYPE, 15_400_000_000n]]),
      utxoCount: 2, txCount: 6, highestTxId: Number(UMBRA_OUTPUTS.height), registeredUtxos: 2, unregisteredUtxos: 0,
    });
  });

  it('reads every page by its cursor and gets what one page gives', async () => {
    const pageOf = new Map<string | undefined, (typeof UMBRA_OUTPUT_PAGES)[number]>(UMBRA_OUTPUT_PAGES.map((page, i) => [i === 0 ? undefined : UMBRA_OUTPUT_PAGES[i - 1]!.nextCursor!, page]));
    const u = await serve((_path, query) => ({ body: pageOf.get(query.cursor) }));
    const paged = await fetchUmbraUnshieldedBalance(u.url, UMBRA_ADDRESS);
    expect(u.requests.map((r) => r.query.cursor)).toEqual([undefined, ...UMBRA_OUTPUT_PAGES.slice(0, -1).map((p) => p.nextCursor)]);
    expect(u.requests.every((r) => r.query.address === UMBRA_ADDRESS)).toBe(true);
    await u.close();
    await serve(() => ({ body: UMBRA_OUTPUTS }));
    expect(paged).toEqual(await fetchUmbraUnshieldedBalance(umbra!.url, UMBRA_ADDRESS));
  });

  it('counts a native output not registered for Dust as unregistered', async () => {
    const unregistered = { ...UMBRA_OUTPUTS, outputs: UMBRA_OUTPUTS.outputs.map((o) => ({ ...o, registeredForDustGeneration: false })) };
    await serve(() => ({ body: unregistered }));
    expect(await fetchUmbraUnshieldedBalance(umbra!.url, UMBRA_ADDRESS)).toMatchObject({ registeredUtxos: 0, unregisteredUtxos: 2 });
  });

  it('refuses an address of another network with what UmbraDB said', async () => {
    await serve(() => ({ status: 400, body: UMBRA_BAD_ADDRESS }));
    const err = await fetchUmbraUnshieldedBalance(umbra!.url, 'mn_addr_undeployed1xyz').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexerQueryError);
    expect((err as Error).message).toBe(`UmbraDB answered ${UMBRA_ROUTES.unshieldedOutputs} with HTTP 400: ${UMBRA_BAD_ADDRESS.error.message}`);
  });
});

describe('UmbraDB refusals and failures', () => {
  it('reads a 429 as the endpoint\'s limit, naming its host', async () => {
    await serve(() => ({ status: 429, body: {}, headers: { 'retry-after': '21' } }));
    const err = await fetchUmbraProtocolVersion(umbra!.url).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EndpointLimitError);
    expect((err as Error).message).toContain('127.0.0.1 answered HTTP 429 (too many requests)');
  });

  it('fails as unreachable, naming UmbraDB and the umbra setting, when nothing listens', async () => {
    const url = await closedPortUrl('http');
    const err = await fetchUmbraTransactionStatus(url, { hash: '00'.repeat(32) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexerUnreachableError);
    expect((err as Error).message).toMatch(/UmbraDB/);
    expect((err as Error).message).toMatch(/umbra/);
  });

  it('stops at once when cancelled, without asking', async () => {
    const u = await serve(() => ({ body: UMBRA_HEAD }));
    const controller = new AbortController();
    controller.abort();
    await expect(fetchUmbraProtocolVersion(u.url, controller.signal)).rejects.toBeInstanceOf(CancelledError);
    expect(u.requests).toEqual([]);
  });
});

describe('the chain head, contracts and state', () => {
  it('gives the protocol version at the committed height', async () => {
    const u = await serve(() => ({ body: UMBRA_HEAD }));
    expect(await fetchUmbraProtocolVersion(u.url)).toBe(BigInt(UMBRA_HEAD.protocolVersion));
    expect(u.requests[0]!.path).toBe(UMBRA_ROUTES.head);
  });

  it('knows a deployed contract by its 0x address, and a 404 as none', async () => {
    const u = await serve((_path, query) => (query.address === `0x${UMBRA_CONTRACT}` ? { body: UMBRA_DEPLOY } : { status: 404, body: UMBRA_NO_DEPLOY }));
    expect(await isUmbraContractDeployed(u.url, UMBRA_CONTRACT)).toBe(true);
    expect(await isUmbraContractDeployed(u.url, '00'.repeat(32))).toBe(false);
    expect(u.requests[0]!.path).toBe(UMBRA_ROUTES.contractDeploy);
  });

  it('gives a contract\'s state as its bytes, asked as octets, and null for no contract', async () => {
    const bytes = Buffer.from(UMBRA_STATE_HEX, 'hex');
    const u = await serve((_path, query) => (query.address === `0x${UMBRA_CONTRACT}` ? { body: new Uint8Array(bytes) } : { status: 404, body: UMBRA_NO_STATE }));
    expect(Buffer.from((await fetchUmbraContractState(u.url, UMBRA_CONTRACT))!)).toEqual(bytes);
    expect(u.requests[0]).toMatchObject({ path: UMBRA_ROUTES.contractState, accept: 'application/octet-stream' });
    expect(await fetchUmbraContractState(u.url, '00'.repeat(32))).toBeNull();
  });
});

describe('a network with UmbraDB reads from it', () => {
  it('reads a transaction\'s status from UmbraDB, never the indexer', async () => {
    const u = await serve(() => ({ body: UMBRA_TRANSACTION }));
    const indexer = await closedPortUrl('http');
    expect(await fetchTransactionStatusFrom({ indexer, umbra: u.url }, { identifier: UMBRA_TRANSFER_IDENTIFIER })).toMatchObject({ state: 'final', result: 'SUCCESS' });
  });

  it('gives a submitted transaction its receipt from UmbraDB, without a fee', async () => {
    await serve(() => ({ body: UMBRA_TRANSACTION }));
    const receipt = await receiptOf({ indexer: await closedPortUrl('http'), umbra: umbra!.url }, UMBRA_TRANSFER_IDENTIFIER, undefined, 1_000);
    expect(receipt).toMatchObject({ listed: true, transaction: { hash: TX.hash.slice(2), block: { height: 4057391 } } });
    expect(receipt.listed && receipt.transaction.feeSpecks).toBe(undefined);
  });

  it('names UmbraDB in a receipt missing because it has not listed the transaction, or did not answer', async () => {
    await serve(() => ({ body: UMBRA_NO_TRANSACTION }));
    const source = { indexer: await closedPortUrl('http'), umbra: umbra!.url };
    expect(await receiptOf(source, UMBRA_TRANSFER_IDENTIFIER, undefined, 1_000)).toEqual({ listed: false, reason: 'UmbraDB has not listed it after 1 s' });
    await umbra!.close();
    await serve(() => ({ status: 500, body: { error: { code: 'internal', message: 'down' } } }));
    expect(await receiptOf({ ...source, umbra: umbra!.url }, UMBRA_TRANSFER_IDENTIFIER, undefined, 1_000)).toMatchObject({ listed: false, reason: expect.stringMatching(/^UmbraDB did not answer: /) });
  });

  it('reads an unshielded balance from UmbraDB, never the indexer\'s subscription', async () => {
    await serve(() => ({ body: UMBRA_OUTPUTS }));
    const summary = await fetchUnshieldedBalance({ indexerWS: await closedPortUrl('ws'), umbra: umbra!.url }, UMBRA_ADDRESS);
    expect(summary.balances.get(NATIVE_TOKEN_TYPE)).toBe(15_400_000_000n);
  });

  it('checks UmbraDB before a command starts: its head must answer', async () => {
    await serve(() => ({ body: UMBRA_HEAD }));
    const network = { indexer: 'unused', node: 'unused', proofServer: 'unused', umbra: umbra!.url };
    expect(endpointsOf(network, { node: false })).toEqual({ indexer: 'unused', umbra: umbra!.url });
    await expect(assertEndpointsReachable({ umbra: umbra!.url })).resolves.toBeUndefined();
    expect(umbra!.requests[0]!.path).toBe(UMBRA_ROUTES.head);
    await umbra!.close();
    await serve(() => ({ status: 502, body: {} }));
    await expect(assertEndpointsReachable({ umbra: umbra!.url })).rejects.toThrow(/UmbraDB .* answered HTTP 502/);
  });
});
