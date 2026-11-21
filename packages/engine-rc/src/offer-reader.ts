// Reads a swap offer from its bytes alone, trusting nothing said about it: a
// sealed ledger-9 transaction whose only part is a shielded offer in the
// guaranteed segment, giving one token for one other. An offer made for one
// wallet pays what it gives to that wallet in the same offer, so its bytes
// show anyone only what it wants; that wallet reads its coin with its keys
// (offerCoinsFor). And which shielded
// coins any transaction spends, so a wallet's spends can be checked against
// the offers it has open.

import { createHash } from 'node:crypto';
import { Transaction, ZswapLocalState, ZswapSecretKeys } from '@midnightntwrk/ledger-v9';
import { NotAnOfferError } from '@kuiralabs/midnight-cli-core/engine';
import type { OfferContents, SwapLeg } from '@kuiralabs/midnight-cli-core';
import { deriveShieldedSeed } from './derivation.ts';

export function readOffer(txHex: string): OfferContents {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(txHex)) throw new NotAnOfferError('it is not hex');
  const bytes = Buffer.from(txHex, 'hex');
  let tx;
  try {
    tx = Transaction.deserialize('signature', 'proof', 'binding', bytes);
  } catch (cause) {
    throw new NotAnOfferError('it is not a sealed ledger-9 transaction', { cause });
  }
  const offer = tx.guaranteedOffer;
  if (offer === undefined || (tx.fallibleOffer?.size ?? 0) > 0 || (tx.intents?.size ?? 0) > 0) {
    throw new NotAnOfferError('a swap offer has shielded parts only, in the guaranteed segment');
  }
  // Deltas are inputs minus outputs: what the maker gives is in surplus, what it wants in deficit.
  // An offer made for one wallet pays what it gives in the offer itself, so that token nets to nothing.
  const gives = [...offer.deltas].filter(([, delta]) => delta > 0n);
  const wants = [...offer.deltas].filter(([, delta]) => delta < 0n);
  if (gives.length > 1 || wants.length !== 1) {
    throw new NotAnOfferError(`a swap offer gives one token for one other, not ${gives.length} for ${wants.length}`);
  }
  if (offer.inputs.length === 0) throw new NotAnOfferError('a swap offer spends a coin of the maker\'s, and this spends none');
  const [[wantToken, want]] = wants;
  const give = gives[0];
  return {
    id: createHash('sha256').update(bytes).digest('hex'),
    want: { token: wantToken, amount: -want },
    ...(give === undefined ? {} : { give: { token: give[0], amount: give[1] } }),
    nullifiers: offer.inputs.map((input) => input.nullifier),
  };
}

/**
 * The coins a swap offer (a sealed ledger-9 transaction, hex) pays the wallet
 * with this shielded seed, by their token and value: the offer's outputs
 * whose ciphertext the wallet's keys open, as its local state receives them
 * when the offer is applied to it. The keys are cleared after. Throws
 * NotAnOfferError for bytes that aren't a sealed ledger-9 transaction.
 */
export function offerCoinsFor(txHex: string, shieldedSeed: Uint8Array): SwapLeg[] {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(txHex)) throw new NotAnOfferError('it is not hex');
  let offer;
  try {
    offer = Transaction.deserialize('signature', 'proof', 'binding', Buffer.from(txHex, 'hex')).guaranteedOffer;
  } catch (cause) {
    throw new NotAnOfferError('it is not a sealed ledger-9 transaction', { cause });
  }
  if (offer === undefined) return [];
  const keys = ZswapSecretKeys.fromSeed(shieldedSeed);
  try {
    // Applied to an empty local state, the offer's outputs this wallet can open are its received coins.
    const { changes } = new ZswapLocalState().applyWithChanges(keys, offer);
    return changes.flatMap((change) => change.receivedCoins).map((coin) => ({ token: coin.type, amount: coin.value }));
  } finally {
    keys.clear();
  }
}

/** The coins a swap offer (a sealed ledger-9 transaction, hex) pays the wallet with this seed (EngineKeys.offerCoinsFor). */
export function walletOfferCoins(txHex: string, seed: Buffer): SwapLeg[] {
  return offerCoinsFor(txHex, deriveShieldedSeed(seed));
}

/**
 * The identifier the wallet SDK's submit returns for a sealed transaction (its
 * last), which mn reports as the `txHash` of a transfer, a swap's take and a
 * cancel; from its bytes (hex). Throws when the bytes aren't a sealed ledger-9
 * transaction with one.
 */
export function transactionIdentifier(txHex: string): string {
  const identifier = Transaction.deserialize('signature', 'proof', 'binding', Buffer.from(txHex, 'hex')).identifiers().at(-1);
  if (identifier === undefined) throw new Error('The transaction has no identifier');
  return identifier;
}

/** The nullifiers of the shielded coins a transaction (hex, sealed or not) spends, in every segment. */
export function spentNullifiers(txHex: string): string[] {
  const bytes = Buffer.from(txHex, 'hex');
  let tx;
  try {
    tx = Transaction.deserialize('signature', 'proof', 'binding', bytes);
  } catch {
    tx = Transaction.deserialize('signature', 'proof', 'pre-binding', bytes);
  }
  const offers = [tx.guaranteedOffer, ...(tx.fallibleOffer?.values() ?? [])];
  return offers.flatMap((offer) => offer?.inputs.map((input) => input.nullifier) ?? []);
}
