// Reads from an UmbraDB module API (its REST routes over the chain) instead of
// the indexer's GraphQL: a network's `umbra` endpoint. UmbraDB has no fee on a
// transaction, so a status read from it carries none. Ids go to it as 0x and
// lowercase hex, and come back so; mn's own are bare hex.

import { assertEndpointUsable, endpointRefusal, endpointUnreachable, NATIVE_TOKEN_TYPE, throwIfCancelled, type BalanceSummary } from '@kuiralabs/midnight-cli-core';
import { IndexerQueryError, IndexerUnreachableError } from './indexer-graphql.ts';
import type { TransactionStatus, TxReference, TxResultStatus } from './tx-status.ts';

/** The module API's routes mn reads, below the endpoint's URL. */
export const UMBRA_ROUTES = {
  head: '/chain/head',
  transaction: '/chain/transaction',
  unshieldedOutputs: '/unshielded/outputs',
  contractDeploy: '/contracts/deploy',
  contractState: '/contracts/state',
} as const;

const QUERY_TIMEOUT_MS = 10_000;
/** How many outputs a page of an address's asks for: the most the route serves. */
const OUTPUTS_PAGE_LIMIT = 1000;

/** UmbraDB's answer to a request it refuses: `{ error: { code, message } }`. */
interface UmbraErrorBody { error?: { code?: string; message?: string } }

/**
 * GET `route` with `query` from the module API at `base`: the parsed JSON, or
 * null when it answers 404 (nothing at that id). Throws IndexerUnreachableError
 * when it can't be reached, the endpoint errors for a refusal (a 429 is its
 * limit), IndexerQueryError for any other answer, and CancelledError when
 * `signal` cancels it.
 */
async function umbraGet<T>(base: string, route: string, query: Record<string, string>, signal?: AbortSignal): Promise<T | null> {
  const res = await umbraFetch(base, route, query, 'application/json', signal);
  if (res === null) return null;
  try {
    return await res.json() as T;
  } catch (err) {
    throwIfCancelled(signal);
    throw new IndexerQueryError(`UmbraDB's answer to ${route} is not JSON: ${(err as Error).message}`);
  }
}

async function umbraFetch(base: string, route: string, query: Record<string, string>, accept: string, signal?: AbortSignal): Promise<Response | null> {
  assertEndpointUsable(base);
  throwIfCancelled(signal);
  const url = `${base.replace(/\/+$/, '')}${route}?${new URLSearchParams(query).toString()}`;
  const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept }, signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]) });
  } catch (err) {
    throwIfCancelled(signal);
    throw new IndexerUnreachableError(endpointUnreachable('UmbraDB', base, err).message, { cause: err });
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    const refusal = endpointRefusal(base, res.status);
    if (refusal !== undefined) throw refusal;
    const said = await res.json().then((b) => (b as UmbraErrorBody).error?.message, () => undefined);
    throw new IndexerQueryError(`UmbraDB answered ${route} with HTTP ${res.status}${said === undefined ? '' : `: ${said}`}`);
  }
  return res;
}

const hex0x = (bare: string): string => `0x${bare.toLowerCase().replace(/^0x/, '')}`;
const bareHex = (prefixed: string): string => prefixed.replace(/^0x/, '');

interface UmbraTransaction {
  hash: string;
  height: string;
  blockHash: string;
  blockTime: string;
  kind: 'regular' | 'system';
  outcome?: 'success' | 'partial' | 'failure' | null;
  segments?: Array<{ segment: number; success: boolean }> | null;
  identifiers?: string[] | null;
}

const RESULT_OF_OUTCOME: Readonly<Record<'success' | 'partial' | 'failure', TxResultStatus>> = {
  success: 'SUCCESS',
  partial: 'PARTIAL_SUCCESS',
  failure: 'FAILURE',
};

/** What UmbraDB knows of a transaction now: as the indexer's, without the fee. */
export async function fetchUmbraTransactionStatus(base: string, ref: TxReference, signal?: AbortSignal): Promise<TransactionStatus> {
  const query: Record<string, string> = 'hash' in ref ? { hash: hex0x(ref.hash) } : { identifier: hex0x(ref.identifier) };
  const data = await umbraGet<{ transactions: UmbraTransaction[] }>(base, UMBRA_ROUTES.transaction, query, signal);
  // A transaction is applied once; the first is the one that counts.
  const tx = data?.transactions[0];
  if (tx === undefined) return { state: 'notFound' };
  const block = { height: Number(tx.height), hash: bareHex(tx.blockHash), time: new Date(tx.blockTime) };
  if (tx.kind === 'system') return { state: 'final', kind: 'system', hash: bareHex(tx.hash), identifiers: [], block };
  const result = tx.outcome == null ? undefined : RESULT_OF_OUTCOME[tx.outcome];
  return {
    state: 'final',
    kind: 'regular',
    hash: bareHex(tx.hash),
    identifiers: (tx.identifiers ?? []).map(bareHex),
    ...(result === undefined ? {} : { result }),
    ...(result === 'PARTIAL_SUCCESS' ? { segments: (tx.segments ?? []).map((s) => ({ id: s.segment, success: s.success })) } : {}),
    block,
  };
}

interface UmbraOutput {
  intentHash: string;
  outputNo: number;
  tokenType: string;
  value: string;
  height: string;
  txIndex: number;
  spentHeight: string | null;
  spentTxIndex: number | null;
  registeredForDustGeneration: boolean | null;
}

interface UmbraOutputsPage { height: string; outputs: UmbraOutput[]; nextCursor: string | null }

/**
 * An unshielded address's balance from UmbraDB, as the indexer's subscription
 * folds it: unspent outputs by token, the transactions that created or spent
 * them, and the native outputs registered for Dust generation or not.
 * `highestTxId` is the committed height the answer was read at (UmbraDB has no
 * transaction ids). Every page is read at the first page's height.
 */
export async function fetchUmbraUnshieldedBalance(base: string, address: string, signal?: AbortSignal): Promise<BalanceSummary> {
  const balances = new Map<string, bigint>();
  const transactions = new Set<string>();
  let utxoCount = 0;
  let registeredUtxos = 0;
  let unregisteredUtxos = 0;
  let height = 0;
  let cursor: string | null = null;
  do {
    const query: Record<string, string> = { address, limit: String(OUTPUTS_PAGE_LIMIT), ...(cursor === null ? {} : { cursor }) };
    const page = await umbraGet<UmbraOutputsPage>(base, UMBRA_ROUTES.unshieldedOutputs, query, signal);
    if (page === null) throw new IndexerQueryError(`UmbraDB has no ${UMBRA_ROUTES.unshieldedOutputs} route`);
    if (cursor === null) height = Number(page.height);
    for (const output of page.outputs) {
      transactions.add(`${output.height}:${output.txIndex}`);
      if (output.spentHeight !== null) {
        transactions.add(`${output.spentHeight}:${output.spentTxIndex}`);
        continue;
      }
      const tokenType = bareHex(output.tokenType);
      utxoCount++;
      balances.set(tokenType, (balances.get(tokenType) ?? 0n) + BigInt(output.value));
      // Dust registration only applies to native NIGHT outputs.
      if (tokenType === NATIVE_TOKEN_TYPE) {
        if (output.registeredForDustGeneration === true) registeredUtxos++;
        else unregisteredUtxos++;
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { balances, utxoCount, txCount: transactions.size, highestTxId: height, registeredUtxos, unregisteredUtxos };
}

/** The protocol version at UmbraDB's committed height, or null if it gives none. Throws as umbraGet. */
export async function fetchUmbraProtocolVersion(base: string, signal?: AbortSignal): Promise<bigint | null> {
  const head = await umbraGet<{ protocolVersion?: number }>(base, UMBRA_ROUTES.head, {}, signal);
  return typeof head?.protocolVersion === 'number' ? BigInt(head.protocolVersion) : null;
}

/** Whether a contract at `address` (64 hex characters) was deployed, as UmbraDB knows. */
export async function isUmbraContractDeployed(base: string, address: string, signal?: AbortSignal): Promise<boolean> {
  return (await umbraGet<{ deploy: unknown }>(base, UMBRA_ROUTES.contractDeploy, { address: hex0x(address) }, signal)) !== null;
}

/** A contract's state at the committed height, as serialized ContractState bytes, or null when UmbraDB has no contract at `address`. */
export async function fetchUmbraContractState(base: string, address: string, signal?: AbortSignal): Promise<Uint8Array | null> {
  const res = await umbraFetch(base, UMBRA_ROUTES.contractState, { address: hex0x(address) }, 'application/octet-stream', signal);
  if (res === null) return null;
  return new Uint8Array(await res.arrayBuffer());
}
