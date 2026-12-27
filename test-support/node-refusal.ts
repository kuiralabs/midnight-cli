// The node's refusal of a submitted transaction, shaped as the wallet SDK
// delivers it: the submission service's SubmissionError over the node client's
// SubmissionError over the author RPC's error, which carries the pool's numeric
// code (polkadot's RpcError: "1010: Invalid Transaction: Custom error: 115" has
// code 1010). The SDK reads that code to tell a refusal that proves no block
// holds the transaction from one that leaves it open (classifySubmissionFailure).

import { Brand } from 'effect';
import { NodeClientError } from '@midnightntwrk/wallet-sdk/node-client/effect';

type TxData = ConstructorParameters<typeof NodeClientError.SubmissionError>[0]['txData'];
const TX_DATA = Brand.nominal<TxData>()(new Uint8Array([0]));

/**
 * What the submission service's SubmissionError wraps when the node answered
 * `reason`: its leading number is the RPC error's code.
 */
export function nodeAnswered(reason: string): Error {
  const code = Number(/^(\d+):/.exec(reason)?.[1] ?? NaN);
  const rpcError = Object.assign(new Error(reason), Number.isNaN(code) ? {} : { code });
  return new NodeClientError.SubmissionError({ message: 'Transaction submission failed', txData: TX_DATA, cause: rpcError });
}
