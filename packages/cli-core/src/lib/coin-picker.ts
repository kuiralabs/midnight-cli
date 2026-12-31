// Which shielded coin a spend takes next. The SDK's balancer asks for one coin
// at a time, handing over the token's imbalance so far, and by default takes
// the smallest coin it holds unspent, however many that makes. An open swap
// offer's coins are unspent on chain, so a wallet opened later sees them as
// free: spending one cancels the offer. mn's picker skips them (except in the
// cancel of those offers) and takes the fewest coins that cover what is still
// needed: a coin of exactly that amount when there is one, so an offer made
// after a split spends exactly the coin the split made.

import { OfferCoinsInUseError, type OpenOffer } from './open-offers.ts';

/** A coin as the picker reads it: its token and its value. */
export interface PickableCoin {
  readonly type: string;
  readonly value: bigint;
}

/** What a spend may use: every coin but the open offers' (`avoid`, the offer holding each by nullifier), or only the coins of the offers it cancels (`only`). */
export type CoinRule =
  | { readonly kind: 'avoid'; readonly held: ReadonlyMap<string, string> }
  | { readonly kind: 'only'; readonly allowed: ReadonlySet<string> };

/** Of `coins` (one token's), the one to take towards `need`: one worth exactly `need`, else the smallest that covers it, else the largest. */
function nextCoin<C extends PickableCoin>(coins: readonly C[], need: bigint): C {
  const exact = coins.find((coin) => coin.value === need);
  if (exact !== undefined) return exact;
  const covering = coins.filter((coin) => coin.value >= need);
  if (covering.length > 0) return covering.reduce((smallest, coin) => (coin.value < smallest.value ? coin : smallest));
  return coins.reduce((largest, coin) => (coin.value > largest.value ? coin : largest));
}

/**
 * The coin of `tokenType` a spend still needing `need` of it takes next, of
 * `coins`, under `rule`: one worth exactly `need` if there is one, otherwise
 * the smallest that covers it, otherwise the largest, so the spend uses the
 * fewest coins. Undefined when the wallet holds none it may use; throws
 * OfferCoinsInUseError when the only ones left are held by open offers.
 */
export function pickCoin<C extends PickableCoin>(coins: readonly C[], tokenType: string, need: bigint, nullifierOf: (coin: C) => string, rule: CoinRule): C | undefined {
  const ofToken = coins.filter((coin) => coin.type === tokenType);
  const usable = usableCoins(ofToken, nullifierOf, rule);
  if (usable.length > 0) return nextCoin(usable, need);
  if (rule.kind === 'avoid' && ofToken.length > 0) {
    const holding = [...new Set(ofToken.map((coin) => rule.held.get(nullifierOf(coin).toLowerCase())!))];
    throw new OfferCoinsInUseError(holding);
  }
  return undefined;
}

/** The coins of `coins` a spend may use under `rule`. */
function usableCoins<C extends PickableCoin>(coins: readonly C[], nullifierOf: (coin: C) => string, rule: CoinRule): C[] {
  return coins.filter((coin) => {
    const nullifier = nullifierOf(coin).toLowerCase();
    return rule.kind === 'avoid' ? !rule.held.has(nullifier) : rule.allowed.has(nullifier);
  });
}

/** A wallet's coin picking: the picker its SDK balancer calls, the cancel that may spend its offers' coins, and the offer it builds. */
export interface CoinPicking<C extends PickableCoin> {
  /**
   * The coin a spend takes next, as pickCoin picks it under the wallet's open
   * offers now, `imbalance` being the token's imbalance so far as the SDK's
   * balancer hands it over: below 0 by what a transfer or a balancing still
   * needs; in an offer (`offering`), short of what the offer gives by what it
   * still needs.
   */
  pick(coins: readonly C[], tokenType: string, imbalance: bigint): C | undefined;
  /** Runs `work` with only the coins of `offers` spendable: their cancel. */
  cancelling<T>(offers: readonly OpenOffer[], work: () => Promise<T>): Promise<T>;
  /**
   * Runs `work`, the build of an offer giving `gives` (each token's amount),
   * with the picks towards those amounts: the fewest coins that cover each.
   * One offer is built at a time; another waits for it.
   */
  offering<T>(gives: ReadonlyMap<string, bigint>, work: () => Promise<T>): Promise<T>;
}

/**
 * The coin picking of a wallet whose open offers `openOffers` reads (mn's
 * record, read at each pick, so an offer made since counts) and whose coins'
 * nullifiers `nullifierOf` gives.
 */
export function createCoinPicking<C extends PickableCoin>(openOffers: () => readonly OpenOffer[], nullifierOf: (coin: C) => string): CoinPicking<C> {
  let cancel: ReadonlySet<string> | undefined;
  let gives: ReadonlyMap<string, bigint> | undefined;
  let offerBuilt: Promise<unknown> = Promise.resolve();
  const ruleNow = (): CoinRule => {
    if (cancel !== undefined) return { kind: 'only', allowed: cancel };
    const held = new Map<string, string>();
    for (const offer of openOffers()) for (const nullifier of offer.nullifiers) held.set(nullifier.toLowerCase(), offer.id);
    return { kind: 'avoid', held };
  };
  return {
    pick(coins, tokenType, imbalance) {
      // The balancer asks for a coin while the imbalance is short of its target: 0 for a transfer or a balancing, what is given for an offer.
      const give = imbalance >= 0n ? gives?.get(tokenType) : undefined;
      return pickCoin(coins, tokenType, (give ?? 0n) - imbalance, nullifierOf, ruleNow());
    },
    async cancelling(offers, work) {
      if (cancel !== undefined) throw new Error('A cancel of open offers is already being built');
      cancel = new Set(offers.flatMap((offer) => offer.nullifiers.map((n) => n.toLowerCase())));
      try {
        return await work();
      } finally {
        cancel = undefined;
      }
    },
    offering(offerGives, work) {
      const built = offerBuilt.catch(() => {}).then(async () => {
        gives = offerGives;
        try {
          return await work();
        } finally {
          gives = undefined;
        }
      });
      offerBuilt = built;
      return built;
    },
  };
}
