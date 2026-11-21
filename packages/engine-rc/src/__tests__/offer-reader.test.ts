// The offer reader on the rc engine: the shared suite (test-support/offer-reader-suite.ts), and the identifier a sealed transaction's submit returns.

import { describe, expect, it } from 'vitest';
import * as ledger from '@midnightntwrk/ledger-v9';
import { offerCoinsFor, readOffer, spentNullifiers, transactionIdentifier } from '../offer-reader.ts';
import { deriveShieldedSeed } from '../derivation.ts';
import { offerReaderSuite } from '../../../../test-support/offer-reader-suite.ts';
import { TAKEN_SWAP_HEX, TAKEN_SWAP_TX_HASH } from '../../../../test-support/fixtures/taken-swap.ts';
import { OTHER_SEED_HEX, TARGET_SEED_HEX, TARGETED_GIVE, TARGETED_OFFER_HEX, TARGETED_WANT } from '../../../../test-support/fixtures/targeted-offer.ts';
import { SWAP_OFFER_HEX } from '../../../../test-support/fixtures/swap-offer.ts';

offerReaderSuite({ set: 'rc', ledger, readOffer, spentNullifiers });

describe('transactionIdentifier', () => {
  // Regression: a taken offer's transaction was named by its hash, where the take printed this identifier as its txHash.
  it("reads a sealed transaction's bytes as the identifier its submit returned, the txHash mn printed for it", () => {
    expect(transactionIdentifier(TAKEN_SWAP_HEX)).toBe(TAKEN_SWAP_TX_HASH);
    // Not the first of its identifiers: a swap has several, and the submit's is its last.
    const identifiers = ledger.Transaction.deserialize('signature', 'proof', 'binding', Buffer.from(TAKEN_SWAP_HEX, 'hex')).identifiers();
    expect(identifiers.length).toBeGreaterThan(1);
    expect(identifiers[0]).not.toBe(TAKEN_SWAP_TX_HASH);
  });

  it('refuses bytes that are no sealed transaction', () => {
    expect(() => transactionIdentifier('00ff')).toThrow();
  });
});

describe('an offer made for one wallet', () => {
  const shieldedSeed = (hex: string) => deriveShieldedSeed(Buffer.from(hex, 'hex'));

  it('shows anyone only what it wants, and the coins it spends', () => {
    const offer = readOffer(TARGETED_OFFER_HEX);
    expect(offer.want).toEqual({ token: TARGETED_WANT, amount: 7n });
    expect(offer).not.toHaveProperty('give');
    expect(offer.nullifiers).toHaveLength(1);
  });

  it('pays the wallet it is for what it gives, as that wallet reads it with its keys, and pays any other wallet nothing', () => {
    expect(offerCoinsFor(TARGETED_OFFER_HEX, shieldedSeed(TARGET_SEED_HEX))).toEqual([{ token: TARGETED_GIVE, amount: 10n }]);
    expect(offerCoinsFor(TARGETED_OFFER_HEX, shieldedSeed(OTHER_SEED_HEX))).toEqual([]);
  });

  it("reads an offer anyone can take as paying the reader nothing: its maker's want is the maker's own", () => {
    expect(offerCoinsFor(SWAP_OFFER_HEX, shieldedSeed(TARGET_SEED_HEX))).toEqual([]);
  });

  it('refuses bytes that are no sealed transaction as no offer', () => {
    expect(() => offerCoinsFor('zz', shieldedSeed(TARGET_SEED_HEX))).toThrow('it is not hex');
    expect(() => offerCoinsFor('deadbeef', shieldedSeed(TARGET_SEED_HEX))).toThrow('it is not a sealed ledger-9 transaction');
  });
});
