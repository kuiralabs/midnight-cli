import type { CodeRegistry } from './error-codes.ts';
// Structured exit codes and error classification for CLI
// Used by both JSON mode and non-JSON error reporting

// ── Exit codes ──────────────────────────────────────────
export const EXIT_SUCCESS = 0;
export const EXIT_GENERAL_ERROR = 1;
export const EXIT_INVALID_ARGS = 2;
export const EXIT_WALLET_NOT_FOUND = 3;
export const EXIT_NETWORK_ERROR = 4;
export const EXIT_INSUFFICIENT_BALANCE = 5;
export const EXIT_TX_REJECTED = 6;
export const EXIT_CANCELLED = 7;

// ── Machine-readable error code strings ─────────────────
/**
 * @deprecated Each package defines its own codes (`<package>.codes.ts`, made
 * with defineCodes), and classifyError reads them from the installed
 * packages' registry. Kept, with every code those define, until callers move.
 */
export const ERROR_CODES = {
  INVALID_ARGS: 'INVALID_ARGS',
  WALLET_NOT_FOUND: 'WALLET_NOT_FOUND',
  NETWORK_ERROR: 'NETWORK_ERROR',
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  TX_REJECTED: 'TX_REJECTED',
  /** The node didn't settle a submission and mn's wait for it ended first: it may still land. Recovery: check midnight tx status before sending again. */
  TX_OUTCOME_UNKNOWN: 'TX_OUTCOME_UNKNOWN',
  /** The node didn't settle a submission and its time to live passed without it on chain: nothing was spent. Recovery: build and send it again. */
  TX_EXPIRED: 'TX_EXPIRED',
  STALE_UTXO: 'STALE_UTXO',
  /** Local wallet cache disagrees with chain state (e.g. localnet reset, remote testnet re-index). Recovery: `mn cache clear --wallet <name>` then retry. */
  STALE_CACHE: 'STALE_CACHE',
  PROOF_TIMEOUT: 'PROOF_TIMEOUT',
  /** Proof server rejected or failed to generate the ZK proof for a write transaction. Often a stale commitment tree or an unreachable proof server. Recovery: ensure proof server is running, then retry; if persistent, `mn cache clear` to force a fresh sync. */
  PROOF_FAILURE: 'PROOF_FAILURE',
  /** The proof server URL answers, but not as a proof server (its `/version` gives no version). Recovery: point proof-server at a running proof server. */
  NOT_A_PROOF_SERVER: 'NOT_A_PROOF_SERVER',
  /** Chain rejected the dust spend proof as malformed (substrate "Custom error 170" / `InvalidDustSpendProof`). Almost always a stale commitment tree. Recovery: `mn cache clear --wallet <name>` then retry. */
  INVALID_DUST_PROOF: 'INVALID_DUST_PROOF',
  /** The node refused the fee as too low even with mn's largest margin. Recovery: wait a minute and retry. */
  FEE_TOO_LOW: 'FEE_TOO_LOW',
  /** mn serve's node refused a fee as too low and mn serve now prices with more margin. Recovery: balance the transaction again and submit it. */
  FEE_REPRICED: 'FEE_REPRICED',
  /** Another transaction from the wallet spent the same Dust first. Recovery: run it again once the wallet's other transactions have landed. */
  DUST_DOUBLE_SPENT: 'DUST_DOUBLE_SPENT',
  /** The node took the transaction, then dropped it as invalid while building a block: another transaction from the wallet spent the same Dust or coin first. Recovery: run it again once the wallet's other transactions have landed. */
  TX_INVALIDATED: 'TX_INVALIDATED',
  DUST_REQUIRED: 'DUST_REQUIRED',
  /** A Dust registration can't pay its fee yet: the wallet's NIGHT hasn't generated enough Dust. Recovery: run `mn dust register` again at the time the message gives, or add NIGHT. */
  DUST_GENERATING: 'DUST_GENERATING',
  /** The chain's clock is behind this computer's (a local chain after the machine slept), so Dust estimates don't hold. Recovery: wait for it to catch up, or restart the local chain. */
  CHAIN_CLOCK_BEHIND: 'CHAIN_CLOCK_BEHIND',
  /** Long-running wallet sync exceeded its deadline. On hosted networks this is most common during the first cold sync; retrying usually progresses since the cache resumes from the last applied event. */
  SYNC_TIMEOUT: 'SYNC_TIMEOUT',
  /** One of a wallet's three wallets hasn't synced past the chain's fork to ledger 9, so no transaction can be built yet. Recovery: run it again; mn reads the shielded and Dust history past the fork first. */
  WALLET_BEHIND_FORK: 'WALLET_BEHIND_FORK',
  CANCELLED: 'CANCELLED',
  /** The chain is still on ledger 8; mn supports ledger 9 only. Recovery: restart or upgrade the local stack (`mn localnet down`, then `mn localnet up`). */
  UNSUPPORTED_LEDGER: 'UNSUPPORTED_LEDGER',
  /** No ledger-9 stack answers at the configured endpoints. Recovery: start one, or fix the endpoints. */
  LOCAL_STACK_UNREACHABLE: 'LOCAL_STACK_UNREACHABLE',
  /** The command is refused on mainnet (an airdrop, a test suite, mn grant) before anything runs. Recovery: run it on undeployed (mn grant runs there only) or a test network. */
  MAINNET_REFUSED: 'MAINNET_REFUSED',
  /** Several local Midnight stacks run and no endpoints were given. Recovery: pass endpoint flags or `midnight config set` them. */
  AMBIGUOUS_LOCAL_STACKS: 'AMBIGUOUS_LOCAL_STACKS',
  /** This Node.js is older than mn supports (22). Recovery: install a current Node.js. */
  UNSUPPORTED_NODE: 'UNSUPPORTED_NODE',
  /** `mn grant`: the wallet has no account on this network yet. Recovery: `mn grant deploy`. */
  NO_ACCOUNT: 'NO_ACCOUNT',
  /** The network is served by Blockfrost and no project id is set. Recovery: `mn config set blockfrost-project-id <project id>`. */
  BLOCKFROST_PROJECT_ID_REQUIRED: 'BLOCKFROST_PROJECT_ID_REQUIRED',
  /** Blockfrost refused the project id. Recovery: check it at blockfrost.io and set it again. */
  BLOCKFROST_PROJECT_ID_REJECTED: 'BLOCKFROST_PROJECT_ID_REJECTED',
  /** Blockfrost is holding the project back (its plan's daily limit, or too many requests at once). Recovery: wait, or see the project's plan. */
  BLOCKFROST_LIMIT_REACHED: 'BLOCKFROST_LIMIT_REACHED',
  /** An endpoint other than Blockfrost refused for its rate limit or plan limit (HTTP 429, or an indexer stream closed for it). Recovery: wait, raise its plan, or use another endpoint. */
  ENDPOINT_LIMIT_REACHED: 'ENDPOINT_LIMIT_REACHED',
  /** The indexer refused a query with a GraphQL error; the message quotes its words. Recovery: don't retry it unchanged; if the words name a limit, report it as a bug in mn. */
  INDEXER_QUERY_REFUSED: 'INDEXER_QUERY_REFUSED',
  /** An endpoint set by flag or config was shut down by its operator. Recovery: unset it (`mn config unset indexer-ws`). */
  ENDPOINT_SHUT_DOWN: 'ENDPOINT_SHUT_DOWN',
  /** The engine's SDK packages reach more than one copy of its ledger: mn was installed without its shrinkwrap (bun's installer). Recovery: install mn with npm. */
  MIXED_SDK_LAYOUT: 'MIXED_SDK_LAYOUT',
  /** Bytes given as a swap offer are not one: not a sealed ledger-9 transaction, or not a shielded half swap. Recovery: ask the maker for the offer again. */
  NOT_AN_OFFER: 'NOT_AN_OFFER',
  /** A swap offer's own terms differ from the agreed ones. Recovery: don't take it; agree the terms again with the maker. */
  TERMS_MISMATCH: 'TERMS_MISMATCH',
  /** A swap offer is past the expiry its maker set. Recovery: ask the maker for a new one. */
  OFFER_EXPIRED: 'OFFER_EXPIRED',
  /** A spend would use coins an open swap offer of this wallet's holds, cancelling it. Recovery: cancel the offer first (mn swap cancel), or wait until it is taken. */
  OFFER_COINS_IN_USE: 'OFFER_COINS_IN_USE',
  /** mn's passphrase was wrong, or a sealed secret was changed. Recovery: run it again with the passphrase mn was protected with. */
  WRONG_PASSPHRASE: 'WRONG_PASSPHRASE',
  /** A secret was needed and no passphrase could be had. Recovery: set MN_PASSPHRASE, MN_PASSPHRASE_FILE or MN_PASSPHRASE_COMMAND, or run at a terminal. */
  PASSPHRASE_REQUIRED: 'PASSPHRASE_REQUIRED',
  /** The host gave mn no place to keep its state. Recovery: give the host its paths. */
  NO_STATE_ROOT: 'NO_STATE_ROOT',
  /** A command that submits a transaction was called without a payer. Recovery: give the call a payer. */
  NO_PAYER: 'NO_PAYER',
  /** Contract scripts run under Node.js, and none was found on PATH. Recovery: install Node.js 22 or later, or run mn under Node. */
  NO_NODE_RUNTIME: 'NO_NODE_RUNTIME',
  /** A compiled contract's contract-info.json is not what the Compact compiler writes. Recovery: compile the contract again. */
  CONTRACT_INFO_INVALID: 'CONTRACT_INFO_INVALID',
  /** The port mn serve was to use is taken by a process that can't serve the command. Recovery: stop that process (the message says how to find it), or use another port. */
  SERVE_PORT_IN_USE: 'SERVE_PORT_IN_USE',
  /** A request to mn serve needed approval and nobody could be asked. Recovery: restart mn serve with --approve-all (or --approve-fees), or run it at a terminal. */
  APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',
  /** The owner refused an agent's tool call at mn serve. Recovery: don't retry it unchanged; ask the user. */
  APPROVAL_REFUSED: 'APPROVAL_REFUSED',
  /** No mn serve runs tools on the MCP server's signer port. Recovery: start `mn serve` at a terminal. */
  SIGNER_NOT_RUNNING: 'SIGNER_NOT_RUNNING',
  /** A command ended with a non-zero exit code without throwing (a test run whose tests failed), run where no process exit code can be set (MCP). */
  COMMAND_FAILED: 'COMMAND_FAILED',
  /** A Compact `assert` failed while the contract ran on this machine, before anything was proven or sent. Recovery: change the call's arguments, or wait until the contract's state allows it. */
  CONTRACT_ASSERTION_FAILED: 'CONTRACT_ASSERTION_FAILED',
  /** The ledger refused a contract call's transaction before it was proven. Recovery: don't retry the same call; report the ledger's reason. */
  CONTRACT_CALL_NOT_WELL_FORMED: 'CONTRACT_CALL_NOT_WELL_FORMED',
  /** No compiled contract was found where the command looked. Recovery: compile the contract, or pass its folder. */
  CONTRACT_NOT_COMPILED: 'CONTRACT_NOT_COMPILED',
  /** A contract's private-state store stayed in use by another process for the 3 minutes a call waits. Recovery: let the other mn finish, then check the contract state before retrying. */
  CONTRACT_STATE_BUSY: 'CONTRACT_STATE_BUSY',
  /** A contract's state on chain can't be decoded by this mn's ledger. Recovery: none from this side; don't retry. */
  CONTRACT_STATE_UNREADABLE: 'CONTRACT_STATE_UNREADABLE',
  /** No dapp.test.json in the folder the test command ran in. Recovery: run it from the dApp's root, or `mn test create`. */
  NO_TEST_CONFIG: 'NO_TEST_CONFIG',
  /** A swap offer's coins are already spent: taken, or cancelled by its maker. Recovery: ask the maker for a new offer. */
  OFFER_TAKEN: 'OFFER_TAKEN',
  /** A swap offer made for another wallet: what it gives is paid to that wallet alone. Recovery: take it with that wallet, or ask the maker for an offer for this one. */
  OFFER_NOT_FOR_THIS_WALLET: 'OFFER_NOT_FOR_THIS_WALLET',
  /** mn's record of a wallet's open swap offers can't be read. Recovery: restore the file, or move it aside. */
  OFFER_RECORD_UNREADABLE: 'OFFER_RECORD_UNREADABLE',
  /** A proving key of the account contract couldn't be had (not published, or the fetch failed). Recovery: set `account-artifacts` to a local build, or retry a failed fetch once. */
  ACCOUNT_KEYS_UNAVAILABLE: 'ACCOUNT_KEYS_UNAVAILABLE',
  /** No contract is deployed at the address on this network. Recovery: check the address and the network. */
  CONTRACT_NOT_FOUND: 'CONTRACT_NOT_FOUND',
  /** The contract declares witnesses and the dApp has no compiled witnesses module. Recovery: build the witnesses, then retry. */
  WITNESSES_NOT_FOUND: 'WITNESSES_NOT_FOUND',
  /** A wallet file's saved addresses are not the ones its seed derives. Recovery: restore the wallet file from a backup, or the wallet from its mnemonic. */
  WALLET_ADDRESS_MISMATCH: 'WALLET_ADDRESS_MISMATCH',
  UNKNOWN: 'UNKNOWN',
} as const;

/** @deprecated A code is a string a package defines; see ERROR_CODES. */
export type ErrorCode = typeof ERROR_CODES[keyof typeof ERROR_CODES];

interface ClassifiedError {
  exitCode: number;
  /** A code one of the installed packages defines (a plugin's included), or one of ERROR_CODES. */
  errorCode: string;
}

/**
 * The error's code and the exit code it ends the CLI with: the definition of
 * the code it carries, among those `codes` defines (the installed packages',
 * a plugin's included); UNKNOWN (exit 1) for an error that carries none of
 * them. Only its `code` is read, never its message.
 */
export function classifyError(err: Error, codes: CodeRegistry): ClassifiedError {
  const code = (err as { code?: unknown }).code;
  const defined = typeof code === 'string' ? codes.code(code) : undefined;
  return defined === undefined
    ? { exitCode: EXIT_GENERAL_ERROR, errorCode: ERROR_CODES.UNKNOWN }
    : { exitCode: defined.exitCode, errorCode: defined.code };
}

/** @deprecated The same as classifyError, now that every classification is by code alone. */
export function classifyByCode(err: Error, codes: CodeRegistry): ClassifiedError {
  return classifyError(err, codes);
}

/**
 * Rewrite error messages that ship a useless tail when the underlying cause
 * is missing. node-fetch emits "request to <URL> failed, reason:" with an
 * empty body when the cause did not carry a `.message`. Surface the URL plus
 * a one-line cause hint so the message is actionable.
 *
 * Mirrors the WebSocket-side fix in the chain package's balance-subscription.ts.
 */
export function humanizeNetworkError(message: string): string {
  // Match "request to <URL> failed, reason:" optionally followed by whitespace
  // and an empty/whitespace-only tail.
  const m = message.match(/^request to (\S+) failed, reason:\s*$/i);
  if (m) {
    const url = m[1];
    return `request to ${url} failed: unable to reach ${url} (connection refused, DNS, or TLS error). Is the indexer running?`;
  }
  return message;
}
