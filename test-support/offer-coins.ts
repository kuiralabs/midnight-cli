// What a swap offer pays a wallet, read by the rc engine (EngineKeys.offerCoinsFor) from the wallet's seed:
// for tests of the swap package, whose wallet sessions answer with what the engine reads.

import type { SwapLeg } from '@kuiralabs/midnight-cli-core';
import { rcKeys } from './rc-engine.ts';

/** The coins the offer (sealed, hex) pays the wallet with this seed (hex). */
export function offerCoinsOfSeed(txHex: string, seedHex: string): SwapLeg[] {
  return rcKeys.offerCoinsFor(txHex, Buffer.from(seedHex, 'hex'));
}
