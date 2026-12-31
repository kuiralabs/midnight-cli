// A contract's raw state read from UmbraDB: the bytes it recorded from preprod
// for the shielded-token minter (test-support/fixtures/umbra-preprod.ts),
// served by a local stand-in and decoded by the real ledger. They are the
// bytes the indexer serves for that contract, so both reads give one state.

import { afterEach, describe, expect, it } from 'vitest';
import { ContractStateUnreadableError } from '@kuiralabs/midnight-cli-core';
import { rawContractState } from '../contract-providers.ts';
import { startLocalUmbra, type LocalUmbra } from '../../../../test-support/local-umbra.ts';
import { startLocalIndexer, type LocalIndexer } from '../../../../test-support/local-indexer.ts';
import { closedPort } from '../../../../test-support/closed-port.ts';
import { LEDGER9_PARAMETERS_HEX } from '../../../../test-support/fixtures/ledger9-parameters.ts';
import { TEST_NETWORK_CONFIG } from '../../../../test-support/connector-stub.ts';
import { UMBRA_CONTRACT, UMBRA_NO_STATE, UMBRA_STATE_HEX } from '../../../../test-support/fixtures/umbra-preprod.ts';

let umbra: LocalUmbra | undefined;
let indexer: LocalIndexer | undefined;
afterEach(async () => { await umbra?.close(); await indexer?.close(); umbra = undefined; indexer = undefined; });

const withUmbra = async (respond: Parameters<typeof startLocalUmbra>[0]) => {
  umbra = await startLocalUmbra(respond);
  const unused = `http://127.0.0.1:${await closedPort()}`;
  return { ...TEST_NETWORK_CONFIG, indexer: unused, indexerWS: unused.replace(/^http:/, 'ws:'), umbra: umbra.url };
};

describe('rawContractState on a network with UmbraDB', () => {
  it('decodes the state UmbraDB holds, the same as the indexer\'s read of the same bytes', async () => {
    const fromUmbra = await rawContractState(await withUmbra(() => ({ body: new Uint8Array(Buffer.from(UMBRA_STATE_HEX, 'hex')) })), UMBRA_CONTRACT);
    indexer = await startLocalIndexer(() => JSON.stringify({ data: { block: { height: 4057503, protocolVersion: 2001300, ledgerParameters: LEDGER9_PARAMETERS_HEX }, contract: { state: UMBRA_STATE_HEX } } }));
    const fromIndexer = await rawContractState({ ...TEST_NETWORK_CONFIG, indexer: indexer.url, indexerWS: indexer.url.replace(/^http:/, 'ws:') + '/ws' }, UMBRA_CONTRACT);
    expect(fromUmbra).not.toBeNull();
    expect(fromUmbra).toEqual(fromIndexer);
    expect(umbra!.requests).toEqual([{ path: '/contracts/state', query: { address: `0x${UMBRA_CONTRACT}` }, accept: 'application/octet-stream' }]);
  });

  it('is null when UmbraDB has no contract at the address', async () => {
    expect(await rawContractState(await withUmbra(() => ({ status: 404, body: UMBRA_NO_STATE })), '00'.repeat(32))).toBeNull();
  });

  it('fails as CONTRACT_STATE_UNREADABLE when the bytes don\'t decode', async () => {
    const cut = Buffer.from(UMBRA_STATE_HEX, 'hex').subarray(0, 100);
    await expect(rawContractState(await withUmbra(() => ({ body: new Uint8Array(cut) })), UMBRA_CONTRACT)).rejects.toBeInstanceOf(ContractStateUnreadableError);
  });
});
