// The error codes the chain package's checks raise: the chain's ledger, the
// local stack's endpoints, the chain's clock, and the indexer's refusal of a
// query; and the set a command definition declares when it checks the chain's
// ledger.

import { defineCodeSet, defineCodes, EXIT_NETWORK_ERROR } from '@kuiralabs/midnight-cli-core';

export const chainCodes = defineCodes([
  { code: 'UNSUPPORTED_LEDGER', exitCode: EXIT_NETWORK_ERROR, order: 150, summary: 'The chain is still on ledger 8; mn supports ledger 9 only.', recovery: "Don't retry. Every public network runs ledger 9, so it is a local stack on an older ledger: ask the user to restart or upgrade it (`midnight localnet down`, then `midnight localnet up`, starts a ledger-9 one)." },
  { code: 'LOCAL_STACK_UNREACHABLE', exitCode: EXIT_NETWORK_ERROR, order: 170, summary: 'No ledger-9 stack answers at the configured endpoints.', recovery: 'Ask the user to start their stack or fix the configured node / indexer-ws / proof-server endpoints.' },
  { code: 'INDEXER_QUERY_REFUSED', exitCode: EXIT_NETWORK_ERROR, order: 272, summary: "The indexer answered a query with a GraphQL error: it refused the query as mn asked it (one over a limit of the indexer's, or one it doesn't take). The message quotes the indexer's words.", recovery: "Don't retry it unchanged: the same query is refused again. If the indexer's words name a limit, mn should be splitting the query to fit it: tell the user it is a bug in mn, with the message." },
  { code: 'CHAIN_CLOCK_BEHIND', exitCode: EXIT_NETWORK_ERROR, order: 140, summary: "The chain's clock lags this computer's (a local chain after sleep), so Dust estimates don't hold.", recovery: 'Wait for it to catch up, or ask the user to restart the local chain.' },
]);

/** Checking the chain a command reaches runs ledger 9: a chain on ledger 8, no local stack answering, or the indexer refusing the query. */
export const READS_CHAIN = defineCodeSet('chain', ['UNSUPPORTED_LEDGER', 'LOCAL_STACK_UNREACHABLE', 'INDEXER_QUERY_REFUSED']);
