// mn's coin picking as the SDK's own balancer (getBalanceRecipe) drives it,
// the way the shielded wallet balances an offer (initSwap: no imbalance to
// start, the amount given as the target), a transfer (the amount sent short)
// and a take (the amount the offer wants short). Found on preprod: a wallet
// holding 24 coins of a token, one worth exactly 51, offered 51 and the offer
// spent all 24 (the balancer hands the picker the imbalance so far, 0, which
// no coin equals, so it took the smallest each time).

import { describe, expect, it } from 'vitest';
import { getBalanceRecipe, Imbalances } from '@midnightntwrk/wallet-sdk/capabilities/balancer';
import { createCoinPicking, type CoinPicking } from '@kuiralabs/midnight-cli-core/engine';

const T = 'aa'.repeat(32);
interface Coin { type: string; value: bigint; nonce: string }
const coin = (nonce: string, value: bigint): Coin => ({ type: T, value, nonce });
const nullifierOf = (c: Coin) => `n${c.nonce}`;
// The shielded wallet's cost model and fee token: shielded coins pay no fee.
const SHIELDED_COST_MODEL = { inputFeeOverhead: 0n, outputFeeOverhead: 0n };

/** The balancer's recipe over `coins` with mn's picking, from `initial` imbalances towards `target` ones. */
const balance = (picking: CoinPicking<Coin>, coins: Coin[], initial: Map<string, bigint>, target: Map<string, bigint> = Imbalances.empty()) =>
  getBalanceRecipe<Coin, { type: string; value: bigint }>({
    coins,
    initialImbalances: initial,
    transactionCostModel: SHIELDED_COST_MODEL,
    feeTokenType: '',
    coinSelection: (left, tokenType, imbalance) => picking.pick(left, tokenType, imbalance),
    createOutput: (c) => ({ type: c.type, value: c.value }),
    isCoinEqual: (a, b) => a.nonce === b.nonce,
    targetImbalances: target,
  });

/** An offer's recipe, built as the connector's makeIntent builds it: initSwap's balancing inside `offering`. */
const offerRecipe = (picking: CoinPicking<Coin>, coins: Coin[], give: bigint) =>
  picking.offering(new Map([[T, give]]), async () => balance(picking, coins, Imbalances.empty(), Imbalances.fromEntry(T, give)));

// The preprod wallet: 23 small coins and one of 51.
const dem2Coins = (): Coin[] => [...Array.from({ length: 23 }, (_, i) => coin(`s${i}`, BigInt(1 + (i % 2)))), coin('big', 51n)];

describe("mn's coin picking under the SDK's balancer", () => {
  it('an offer of 51 spends only the coin worth exactly 51, not the 23 small ones beside it', async () => {
    const picking = createCoinPicking<Coin>(() => [], nullifierOf);
    const recipe = await offerRecipe(picking, dem2Coins(), 51n);
    expect(recipe.inputs.map((c) => c.nonce)).toEqual(['big']);
    expect(recipe.outputs).toEqual([]);
  });

  it('an offer with no exact coin spends the fewest that cover it, largest first, with the change as an output', async () => {
    const picking = createCoinPicking<Coin>(() => [], nullifierOf);
    const coins = [coin('a', 2n), coin('b', 30n), coin('c', 1n), coin('d', 25n), coin('e', 3n)];
    const recipe = await offerRecipe(picking, coins, 50n);
    expect(recipe.inputs.map((c) => c.nonce)).toEqual(['b', 'd']);
    expect(recipe.outputs).toEqual([{ type: T, value: 5n }]);
  });

  it('a transfer of 51 (the amount short) spends only the coin worth exactly 51', () => {
    const picking = createCoinPicking<Coin>(() => [], nullifierOf);
    const recipe = balance(picking, dem2Coins(), Imbalances.fromEntry(T, -51n));
    expect(recipe.inputs.map((c) => c.nonce)).toEqual(['big']);
  });

  it("a take, short what the offer wants, spends the smallest coin that covers it, not every small one; the offer's own surplus is paid out", () => {
    const U = 'bb'.repeat(32);
    const picking = createCoinPicking<Coin>(() => [], nullifierOf);
    const coins = [...dem2Coins(), coin('big2', 80n)];
    const recipe = balance(picking, coins, Imbalances.fromEntries([[T, -40n], [U, 7n]]));
    expect(recipe.inputs.map((c) => c.nonce)).toEqual(['big']);
    expect(recipe.outputs).toEqual([{ type: T, value: 11n }, { type: U, value: 7n }]);
  });

  it('a transfer built while an offer is being built still picks for its own amount', async () => {
    const picking = createCoinPicking<Coin>(() => [], nullifierOf);
    const during = await picking.offering(new Map([[T, 51n]]), async () => balance(picking, dem2Coins(), Imbalances.fromEntry(T, -2n)));
    expect(during.inputs.map((c) => c.value)).toEqual([2n]);
  });
});
