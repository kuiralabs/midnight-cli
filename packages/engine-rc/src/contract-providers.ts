// Contract providers — lightweight provider setup for state queries.
// Deploy/call use the runner (generated scripts in dApp context) which build their own providers.

import { indexerPublicDataProvider } from '@midnightntwrk/midnight-js-indexer-public-data-provider';
import type { RawStateValue } from '@kuiralabs/midnight-cli-core/engine';
import { assertEndpointUsable, ContractStateUnreadableError, stateDecodeFailureOf, type NetworkConfig } from '@kuiralabs/midnight-cli-core';
import { ContractState } from '@midnightntwrk/ledger-v9';
import { ContractState as ContractStateV8 } from '@midnightntwrk/ledger-v8';
import { ledgerVersionOfContractState } from '@midnightntwrk/midnight-js-utils';
import { fetchUmbraContractState } from '@kuiralabs/midnight-chain';
import { describeRawState } from './raw-state.ts';

/**
 * Build a lightweight indexer-only provider for state queries.
 * No wallet or proof server needed.
 */
export function buildStateProvider(networkConfig: NetworkConfig) {
  assertEndpointUsable(networkConfig.indexer);
  return indexerPublicDataProvider({
    queryURL: networkConfig.indexer,
    subscriptionURL: networkConfig.indexerWS ?? networkConfig.indexer.replace('http', 'ws'),
  });
}

/**
 * A deployed contract's ledger state as plain JSON, read without its compiled
 * contract; null when no contract is at `address`. The indexer (or UmbraDB,
 * when the network has one) hands the state over as the bytes its ledger
 * wrote: a contract deployed before the ledger-9 fork keeps a ledger-8 state,
 * so both ledgers' decoders are offered.
 */
export async function rawContractState(networkConfig: NetworkConfig, address: string): Promise<RawStateValue | null> {
  if (networkConfig.umbra !== undefined) {
    const bytes = await fetchUmbraContractState(networkConfig.umbra, address);
    // Decoded here, not by midnight-js: whatever the ledger or the tag check throws is the bytes not decoding.
    return bytes === null ? null : decodedOrUnreadable(address, () => decodeStateBytes(bytes), (err) => (err instanceof Error ? err.message : String(err)));
  }
  const found = await buildStateProvider(networkConfig).queryContractState(address);
  if (!found) return null;
  return decodedOrUnreadable(address, () => found.contractState.deserialize({ v9: ContractState, v8: ContractStateV8 }), stateDecodeFailureOf);
}

/** Serialized state bytes, decoded by the ledger their tag names (as midnight-js picks it). */
function decodeStateBytes(bytes: Uint8Array): ContractState | ContractStateV8 {
  return ledgerVersionOfContractState(bytes) === 'v8' ? ContractStateV8.deserialize(bytes) : ContractState.deserialize(bytes);
}

/** The decoded state as JSON. A decode error that `decodeFailure` names a reason for throws CONTRACT_STATE_UNREADABLE with that reason; any other is rethrown. */
function decodedOrUnreadable(address: string, decode: () => ContractState | ContractStateV8, decodeFailure: (err: unknown) => string | undefined): RawStateValue {
  let decoded;
  try {
    decoded = decode();
  } catch (err) {
    const reason = decodeFailure(err);
    throw reason === undefined ? err : new ContractStateUnreadableError(address, reason, { cause: err });
  }
  return describeRawState(decoded.data.state);
}
