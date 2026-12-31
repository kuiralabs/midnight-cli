// Contract runner — execute contract operations in the dApp's own process context.
// Uses mn's serve RPC server for wallet operations (balance, sign, submit).
// The generated script only needs contract SDK + RPC client — no wallet SDK.
// The engine for the network's SDK set writes the script and names the
// packages it imports; the runner adds what every set's script shares, makes
// those packages resolvable from the dApp, and runs it.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync, unlinkSync, existsSync, symlinkSync, readFileSync, mkdirSync, rmdirSync, rmSync, openSync, writeSync, closeSync, renameSync, linkSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { assertEndpointUsable, type ContractKeys, type NetworkConfig, type NetworkName, sdkSetOf, type EngineContractScripts, type HostEngines, type ScriptParts, CancelledError, throwIfCancelled, isTransportFailure, sleep, stateDecodeFailureOf, ContractStateUnreadableError, type TransactionPrice, transactionPriceFromWire } from '@kuiralabs/midnight-cli-core';
import { findContractInfo } from './inspect.ts';
import { assertContractRunsOn } from './runtime-check.ts';
import { WITNESS_FILE_CANDIDATES } from './witness-discovery.ts';
import { coerceArg } from './arg-coerce.ts';
import { resolvePrivateStateSecretKey } from './private-state-secret.ts';
import { openPrivateStateStore } from './private-state-store.ts';
import { CONTRACT_STATE_BUSY, ContractStateBusyError, PRIVATE_STATE_BUSY_WAIT_MS, SCRIPT_NOTICE_MARKER, acquireContractCallLock, holderCommandOf, privateStateBusyText, privateStateNameOf, processIsAlive, retryingWhileLocked, retryWhileLocked, waitForPrivateState } from './private-state-lock.ts';
import { callStateDir, deployStateDir, dropEmptyDeployState, keepDeployState, moveDappStore } from './private-state.ts';
import { CONTRACT_ARGS_FILE_ENV, contractArgsDir, processRuns, readContractArgsFile, removeContractArgsFile, writeContractArgsFile } from './contract-args-file.ts';
import { HELD_COINS_KEY, heldCoinArgumentsOf, type HeldCoin } from './held-coins.ts';
import { redactArgumentValues } from './redact-arguments.ts';
import { callPrivateStateOptions } from './call-private-state.ts';
import { CONTRACT_ASSERTION_FAILED, failedAssertionOf, namingFailedAssertion } from './assertion.ts';
import { CONTRACT_CALL_NOT_WELL_FORMED, MIDNIGHT_JS_TX_NOT_WELL_FORMED, namingNotWellFormedCall } from './not-well-formed.ts';
import { invalidArgumentOf, namingInvalidArgument } from './argument-error.ts';
import { constructorParametersOf } from './constructor-parameters.ts';
import { namingProofServer, PROVING_FAILURE_FN, provingFailureFromWire, type ProvingFailure } from './proving-failure.ts';

// The generated deploy/call script imports SDK packages by bare specifier
// (`@midnightntwrk/midnight-js-contracts`, `ws`, etc.); without help, Node
// resolves those against the user's project, which usually doesn't have them.
// NODE_PATH is honored only by CommonJS resolution, not ESM, so each package
// the script needs is linked by name into the dApp's node_modules instead, and
// Node's normal walk-up from the script finds it there.


export interface RunnerOptions {
  dappDir: string;
  /** The network: its engine writes the script. */
  network: NetworkName;
  /** The state root whose config names the network's SDK set. */
  root: string;
  /** The engines of the host the run is in: the network's engine writes the script. */
  engines: HostEngines;
  networkConfig: NetworkConfig;
  managedDir: string;
  contractName: string;
  servePort: number;
  /** The keys of the wallet mn serve pays from on `servePort` (its ServedWallet's): the script keeps that wallet's private state with them. */
  contractKeys: ContractKeys;
  /**
   * The secret seeded into the contract's initial private state, when not the
   * wallet's own (`contractKeys.privateStateSecret`): 32 bytes of hex (a
   * contract whose constructor reads its owner from a witness), or `legacy`
   * (the wallet's coin public key, mn's default before 0.6.0). It reaches the
   * script through its environment, never its argv or text.
   */
  privateStateSecretKey?: string;
  onMessage?: (msg: string) => void;
  /** Where a note for the person goes (the private-state store moved out of the dApp): the host's notices. */
  notice?: (line: string) => void;
  /** The price mn serve gave the transaction before it was proven, when it gave one. */
  onPriced?: (price: TransactionPrice) => void;
  /** While the script proves its transaction, every WAIT_LINE_EVERY_MS: how long the proof has taken. */
  onProving?: (elapsedMs: number) => void;
  /** Cancels the run: the script's process is stopped. */
  signal?: AbortSignal;
}

export interface DeployOptions extends RunnerOptions {
  privateStateKey?: string;
  /**
   * Constructor arguments passed to the contract's `Constructor` (the WASM
   * function the SDK invokes during `deployContract`). Forwarded to
   * `deployContract({ args: [...] })`. Order matters — match the contract's
   * Compact `constructor(...)` signature. They reach the script through a
   * 0600 file under mn's state root (contract-args-file.ts), never its text.
   */
  args?: unknown[];
}

export interface CallOptions extends RunnerOptions {
  contractAddress: string;
  circuit: string;
  /** The circuit's arguments: through a 0600 file under mn's state root, never the script's text. */
  args?: unknown[];
  privateStateKey?: string;
  /** Called when `privateStateSecretKey` was given but the contract's store already holds a private state without it (call-private-state.ts): the call runs from the stored state. */
  onPrivateStateSecretUnused?: () => void;
}

export interface StateOptions {
  dappDir: string;
  /** The network: its engine writes the script. */
  network: NetworkName;
  /** The state root whose config names the network's SDK set. */
  root: string;
  /** The engines of the host the run is in: the network's engine writes the script. */
  engines: HostEngines;
  networkConfig: NetworkConfig;
  managedDir: string;
  contractName: string;
  contractAddress: string;
  onMessage?: (msg: string) => void;
  /** Cancels the run: the script's process is stopped. */
  signal?: AbortSignal;
}

export interface DeployResult {
  contractAddress: string;
  /** The hash of the deploy's transaction; absent from a script that did not report it. */
  txHash?: string;
  /** One of its identifiers. */
  txId?: string;
}

export interface CallResult {
  status: string;
  circuit: string;
  /** The hash of the call's transaction; absent from a script that did not report it. */
  txHash?: string;
  /** One of its identifiers. */
  txId?: string;
  /** The coins the call gave the contract that the script recorded in the private state (held-coins.ts); absent when none. */
  heldCoins?: HeldCoin[];
  /** True when the given private-state secret seeded nothing: the store held a private state without it. */
  privateStateSecretUnused?: boolean;
}

export interface StateResult {
  fields: Record<string, string>;
  /** Each map by its entry count; null when the contract's map couldn't say. */
  maps: Record<string, { size: number | null }>;
}

// The indexer's URLs reach a generated script through its environment, not
// its text: on a network Blockfrost serves they carry the user's project id,
// and the script is a file in the dApp's directory until the run ends.
const INDEXER_URL_ENV = 'MN_INDEXER_URL';
const INDEXER_WS_URL_ENV = 'MN_INDEXER_WS_URL';

// The wallet's private-state secret, store password and store account reach a
// deploy or call script through its environment too, never its text or argv.
const PRIVATE_STATE_SECRET_ENV = 'MN_PRIVATE_STATE_SECRET';
const PRIVATE_STATE_PASSWORD_ENV = 'MN_PRIVATE_STATE_PASSWORD';
const PRIVATE_STATE_ACCOUNT_ENV = 'MN_PRIVATE_STATE_ACCOUNT';
// The store's folder, under mn's state root (private-state.ts).
const PRIVATE_STATE_DIR_ENV = 'MN_PRIVATE_STATE_DIR';
// Set to 1, a deploy or call script stops once its transaction is priced.
const DRY_RUN_ENV = 'MN_DRY_RUN';
/** Marks the line a deploy or call script writes with its transaction's price (JSON after it). */
export const SCRIPT_PRICED_MARKER = '__MN_PRICED__';
/** Marks the line a deploy or call script writes while its proof runs: the milliseconds it has taken. */
export const SCRIPT_PROVING_MARKER = '__MN_PROVING__';

/** What a deploy or call script keeps the wallet's private state with: the secret it seeds, and the store's password and account. */
export function privateStateEnvironment({ contractKeys, privateStateSecretKey }: Pick<RunnerOptions, 'contractKeys' | 'privateStateSecretKey'>): Record<string, string> {
  return {
    [PRIVATE_STATE_SECRET_ENV]: privateStateSecretKey ?? contractKeys.privateStateSecret,
    // Whether the secret is the caller's (--secret-key): a call checks it against a stored private state.
    ...(privateStateSecretKey === undefined ? {} : { [`${PRIVATE_STATE_SECRET_ENV}_GIVEN`]: '1' }),
    [PRIVATE_STATE_PASSWORD_ENV]: contractKeys.storagePassword,
    [PRIVATE_STATE_ACCOUNT_ENV]: contractKeys.storageAccountId,
  };
}

export function indexerEnvironment(networkConfig: NetworkConfig): Record<string, string> {
  assertEndpointUsable(networkConfig.indexer);
  return {
    [INDEXER_URL_ENV]: networkConfig.indexer,
    [INDEXER_WS_URL_ENV]: networkConfig.indexerWS ?? networkConfig.indexer.replace('http', 'ws'),
  };
}

export async function runState(options: StateOptions): Promise<StateResult> {
  // Every run, whoever starts it (dev, test, a program): the contract must suit the network's engine.
  throwIfCancelled(options.signal);
  await assertContractRunsOn(findContractInfo(options.managedDir).info, options.network, options.root, options.engines);
  const engine = await options.engines.load(sdkSetOf(options.network, options.root));
  const scripts = { ...engine.contracts.scripts, set: engine.set };
  const script = scripts.state(options, SCRIPT_PARTS);
  const result = await executeScript({ dir: options.dappDir, script, packages: scripts, onMessage: options.onMessage, env: indexerEnvironment(options.networkConfig), signal: options.signal })
    .catch((err: unknown) => { throw namingUnreadableState(err, options.contractAddress); });
  try {
    return JSON.parse(result) as StateResult;
  } catch {
    throw new Error(`State script returned unexpected output:\n${result}`);
  }
}

/** A deploy script's run: what it wrote to stdout, and the folder of the deploy's own private-state store. A failed run's store is dropped when empty, or said to be kept. */
async function executeDeployScript(options: DeployOptions, extraEnv: Record<string, string>): Promise<{ stdout: string; staging: string }> {
  // Every run, whoever starts it (dev, test, a program): the contract must suit the network's engine.
  throwIfCancelled(options.signal);
  const info = findContractInfo(options.managedDir).info;
  await assertContractRunsOn(info, options.network, options.root, options.engines);
  const engine = await options.engines.load(sdkSetOf(options.network, options.root));
  const scripts = { ...engine.contracts.scripts, set: engine.set };
  const script = scripts.deploy(options, SCRIPT_PARTS);
  const notice = options.notice ?? (() => {});
  noteMovedStore(moveDappStore(options.root, options.dappDir), notice);
  // The deploy's own store until its address is known.
  const staging = deployStateDir(options.root, options.network);
  const env = { ...indexerEnvironment(options.networkConfig), ...privateStateEnvironment(options), [PRIVATE_STATE_DIR_ENV]: staging, ...extraEnv };
  try {
    const stdout = await executeScript({ dir: options.dappDir, script, packages: scripts, onMessage: options.onMessage, onNotice: notice, onPriced: options.onPriced, onProving: options.onProving, env, signal: options.signal, args: { dir: contractArgsDir(options.root), values: options.args ?? [] } });
    return { stdout, staging };
  } catch (err) {
    keepFailedDeployState(staging, notice);
    throw namingInvalidArgument(namingFailedAssertion(await namingProofServer(err, options.networkConfig.proofServer, options.signal), options.contractName, undefined), info, undefined, constructorParametersOf(info.managedDir) ?? []);
  }
}

/** Drops the store of a deploy that failed or never ran when it is empty; says where it is kept otherwise. */
function keepFailedDeployState(staging: string, notice: (line: string) => void): void {
  if (!dropEmptyDeployState(staging)) notice(`The private state of the deploy that failed is kept at ${staging}.`);
}

export async function runDeploy(options: DeployOptions): Promise<DeployResult> {
  const notice = options.notice ?? (() => {});
  const { stdout, staging } = await executeDeployScript(options, {});
  let deployed: DeployResult;
  try {
    deployed = JSON.parse(stdout) as DeployResult;
  } catch {
    keepFailedDeployState(staging, notice);
    throw new Error(`Deploy script returned unexpected output:\n${stdout}`);
  }
  const kept = keepDeployState(staging, options.root, options.network, deployed.contractAddress);
  if (kept === staging) notice(`A private-state store for contract ${deployed.contractAddress} was there already; the deploy's is kept at ${staging}.`);
  return deployed;
}

/** The script ended without the price it stops at on a dry run: mn serve gave none. */
export class NotPricedError extends Error {
  constructor(what: string) {
    super(`The ${what} script ended without a price for its transaction: mn serve gave none.`);
    this.name = 'NotPricedError';
    Object.setPrototypeOf(this, NotPricedError.prototype);
  }
}

/** Runs `run` with `options` reporting their price to it as well, and returns the price; NotPricedError when none came. */
async function pricedBy<O extends RunnerOptions>(options: O, what: string, run: (options: O) => Promise<unknown>): Promise<TransactionPrice> {
  let priced: TransactionPrice | undefined;
  await run({ ...options, onPriced: (price) => { priced = price; options.onPriced?.(price); } });
  if (priced === undefined) throw new NotPricedError(what);
  return priced;
}

/**
 * A deploy's price, from the deploy script stopped once midnight-js hands it
 * the transaction to prove: nothing is proven or sent, and the deploy's
 * private-state store, empty, is dropped.
 */
export function priceDeploy(options: DeployOptions): Promise<TransactionPrice> {
  return pricedBy(options, 'deploy', async (priced) => {
    const { staging } = await executeDeployScript(priced, { [DRY_RUN_ENV]: '1' });
    keepFailedDeployState(staging, options.notice ?? (() => {}));
  });
}

/** Says where the store an earlier mn kept in the dApp went. */
function noteMovedStore(moved: { from: string; to: string } | undefined, notice: (line: string) => void): void {
  if (moved !== undefined) notice(`Moved the contract private-state store out of the dApp: ${moved.from} is now ${moved.to} (mn keeps private state under its state root, one store per contract).`);
}

/** The line a dry-run call script writes on stdout when the given private-state secret seeded nothing. */
const PRIVATE_STATE_SECRET_UNUSED_LINE = JSON.stringify({ privateStateSecretUnused: true });

/** A call script's run, with the contract's call lock held: what it wrote to stdout. */
async function executeCallScript(options: CallOptions, extraEnv: Record<string, string>): Promise<string> {
  // Every run, whoever starts it (dev, test, a program): the contract must suit the network's engine.
  throwIfCancelled(options.signal);
  await assertContractRunsOn(findContractInfo(options.managedDir).info, options.network, options.root, options.engines);
  const engine = await options.engines.load(sdkSetOf(options.network, options.root));
  const scripts = { ...engine.contracts.scripts, set: engine.set };
  const info = findContractInfo(options.managedDir).info;
  const script = scripts.call({ ...options, heldCoinArguments: heldCoinArgumentsOf(info, options.circuit) }, SCRIPT_PARTS);
  const notice = options.notice ?? (() => {});
  noteMovedStore(moveDappStore(options.root, options.dappDir), notice);
  const store = callStateDir(options.root, options.network, options.contractAddress, options.dappDir);
  if (store.copiedFrom !== undefined) notice(`Contract ${options.contractAddress} had no private-state store of its own yet: it starts from a copy of the one moved out of the dApp (${store.copiedFrom}), now at ${store.dir}.`);
  const env = { ...indexerEnvironment(options.networkConfig), ...privateStateEnvironment(options), [PRIVATE_STATE_DIR_ENV]: store.dir, ...extraEnv };
  // One call at a time on the contract's private state, for the script's whole run: it reads the state before it submits and writes it after the transaction lands.
  const release = await acquireContractCallLock(
    { fs: { existsSync, mkdirSync, openSync, writeSync, closeSync, readFileSync, renameSync, linkSync, rmSync }, join, isAlive: processIsAlive, now: () => Date.now(), sleep },
    store.dir,
    { pid: process.pid, command: holderCommandOf(process.argv) },
    { address: options.contractAddress, timeoutMs: PRIVATE_STATE_BUSY_WAIT_MS, notice, progress: (line) => options.onMessage?.(line), signal: options.signal },
  );
  try {
    return await executeScript({ dir: options.dappDir, script, packages: scripts, onMessage: options.onMessage, onNotice: notice, onPriced: options.onPriced, onProving: options.onProving, env, signal: options.signal, args: { dir: contractArgsDir(options.root), values: options.args ?? [] } });
  } catch (err) {
    throw namingInvalidArgument(namingNotWellFormedCall(namingFailedAssertion(namingUnreadableState(await namingProofServer(err, options.networkConfig.proofServer, options.signal), options.contractAddress), options.contractName, options.circuit), options.contractName, options.circuit), info, options.circuit, []);
  } finally {
    release();
  }
}

export async function runCall(options: CallOptions): Promise<CallResult> {
  const result = await executeCallScript(options, {});
  let called: CallResult;
  try {
    called = JSON.parse(result) as CallResult;
  } catch {
    throw new Error(`Call script returned unexpected output:\n${result}`);
  }
  if (called.privateStateSecretUnused === true) options.onPrivateStateSecretUnused?.();
  return called;
}

/**
 * A circuit call's price, from the call script stopped once midnight-js hands
 * it the transaction to prove: the circuit ran on the contract's state, and
 * nothing is proven, sent, or written to its private state.
 */
export function priceCall(options: CallOptions): Promise<TransactionPrice> {
  return pricedBy(options, 'call', async (priced) => {
    // A dry run's stdout has no result: only, as a line of its own, what it found of a given secret.
    const written = await executeCallScript(priced, { [DRY_RUN_ENV]: '1' });
    if (written.split('\n').some((line) => line.trim() === PRIVATE_STATE_SECRET_UNUSED_LINE)) options.onPrivateStateSecretUnused?.();
  });
}

// ── Shared script fragments ──

/** Minimal JSON-RPC client over WebSocket that talks to mn serve. */
export function rpcClientCode(servePort: number, wsSpecifier: string = 'ws'): string {
  return `
import WebSocket from ${JSON.stringify(wsSpecifier)};

const RPC_URL = 'ws://127.0.0.1:${servePort}';
let rpcId = 0;
let rpcWs;

// Opens the socket, then connects to the wallet for networkId, as the DApp
// connector API has a dApp do before any other call.
async function rpcConnect(networkId) {
  await new Promise((resolve, reject) => {
    rpcWs = new WebSocket(RPC_URL);
    rpcWs.on('open', () => resolve(rpcWs));
    rpcWs.on('error', (err) => reject(new Error('Cannot connect to mn serve at ' + RPC_URL + ': ' + err.message, { cause: err })));
    setTimeout(() => reject(new Error('Timeout connecting to mn serve at ' + RPC_URL)), 5000);
  });
  await rpcCall('connect', { networkId });
}

function rpcCall(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    const timeout = setTimeout(() => reject(new Error('RPC timeout for ' + method)), 300000);

    const handler = (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.id === id) {
          clearTimeout(timeout);
          rpcWs.removeListener('message', handler);
          // mn serve's failure, with mn's code for it when the server gave one,
          // kept as the last refusal for the prelude's fail (see SCRIPT_PRELUDE).
          if (msg.error) reject(globalThis.mnServeRefusal = Object.assign(new Error(msg.error.message || JSON.stringify(msg.error)), typeof msg.error.data?.mnCode === 'string' ? { code: msg.error.data.mnCode } : {}));
          else resolve(msg.result);
        }
      } catch {}
    };

    rpcWs.on('message', handler);
    rpcWs.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

function rpcClose() {
  if (rpcWs) rpcWs.close();
}
`;
}

// ── Script generation ──

/**
 * Inline arg-coercion helper for the generated bridge script. Compact
 * circuits use only a small set of runtime types (BigInt for Uint, Uint8Array
 * for Bytes, primitives, plus structs of these), but JSON arg payloads —
 * coming from CLI `--args` flags or MCP `args` params — can only encode
 * numbers, strings, arrays, objects, and booleans. We coerce predictably:
 *
 *   - number              → BigInt              (Uint<N> circuit args within
 *                                                Number.MAX_SAFE_INTEGER)
 *   - "123n"              → BigInt(123)         (BigInt literal syntax — for
 *                                                values bigger than what JSON
 *                                                numbers can carry safely;
 *                                                e.g. registerProvider's
 *                                                256-bit field elements)
 *   - array of 0–255 ints → Uint8Array          (Bytes<N> circuit args)
 *   - object              → recurse into values (Struct args; field types
 *                                                inferred per-value)
 *   - array (non-byte)    → recurse into items
 *
 * Plain strings, booleans, null, and Uint8Array pass through unchanged.
 *
 * Implementation lives in arg-coerce.ts so we can unit-test it directly.
 * Here it's serialized via .toString() and bound to a stable `coerceArg`
 * const in the generated bridge — bun's minifier mangles the function's
 * own name, so we can't rely on the inlined body declaring it under the
 * expected identifier. Wrapping in parens + assigning to const keeps the
 * call site (`...map(coerceArg)`) referring to the right thing regardless.
 */
const ARG_COERCE_FN = `\nconst coerceArg = (${coerceArg.toString()});\n`;

// resolvePrivateStateSecretKey serialized for the generated script (the same
// .toString()-inlining trick as ARG_COERCE_FN, so the script's
// makeInitialPrivateState and the test suite share one implementation).
const PRIVATE_STATE_SECRET_FN = `\nconst resolvePrivateStateSecretKey = (${resolvePrivateStateSecretKey.toString()});\n`;

// openPrivateStateStore serialized for the generated script, the same way.
const PRIVATE_STATE_STORE_FN = `\nconst openPrivateStateStore = (${openPrivateStateStore.toString()});\n`;

// waitForPrivateState serialized for the generated script, the same way.
const PRIVATE_STATE_WAIT_FN = `\nconst waitForPrivateState = (${waitForPrivateState.toString()});\nconst retryingWhileLocked = (${retryingWhileLocked.toString()});\nconst retryWhileLocked = (${retryWhileLocked.toString()});\nconst privateStateBusyText = (${privateStateBusyText.toString()});\n`;

/** Marks the line a generated script reports its failure on, so mn can tell it from progress and warnings. */
export const SCRIPT_ERROR_MARKER = '__MN_ERROR__';

// isTransportFailure serialized for the generated script (the same
// .toString()-inlining trick as ARG_COERCE_FN): the script names a connection
// it could not make (to mn serve, the indexer, the proof server) itself.
const TRANSPORT_FAILURE_FN = `\nconst isTransportFailure = (${isTransportFailure.toString()});\n`;

// stateDecodeFailureOf serialized for the generated script, the same way: a
// contract state the ledger can't decode is reported with what the ledger said.
const STATE_DECODE_FAILURE_FN = `\nconst stateDecodeFailureOf = (${stateDecodeFailureOf.toString()});\n`;

// redactArgumentValues serialized for the generated script, the same way: a
// failure never carries the value of an argument out of the script.
const REDACT_ARGUMENTS_FN = `\nconst redactArgumentValues = (${redactArgumentValues.toString()});\n`;

// readContractArgsFile serialized for the generated script, the same way.
const CONTRACT_ARGS_FN = `\nconst readContractArgsFile = (${readContractArgsFile.toString()});\n`;

// callPrivateStateOptions serialized for the generated call script, the same way.
const CALL_PRIVATE_STATE_FN = `\nconst callPrivateStateOptions = (${callPrivateStateOptions.toString()});\n`;
// failedAssertionOf serialized for the generated script, the same way: an
// assert the circuit or constructor failed is reported with its own text.
const FAILED_ASSERTION_FN = `\nconst failedAssertionOf = (${failedAssertionOf.toString()});\n`;
// invalidArgumentOf serialized for the generated script, the same way: an
// argument the contract refused is reported as INVALID_ARGS, counted as given.
const INVALID_ARGUMENT_FN = `\nconst invalidArgumentOf = (${invalidArgumentOf.toString()});\n`;

/** The code a script reports a contract state the ledger can't decode with: the runner names the contract (ContractStateUnreadableError). */
const CONTRACT_STATE_UNREADABLE = 'CONTRACT_STATE_UNREADABLE';

/**
 * First in every generated script: report any failure (a rejected top-level
 * await included) as one marked line, its message and its code, then exit 1:
 * the code it carries (mn serve's code for a failure there), NETWORK_ERROR
 * for a connection that could not be made, which carries only the socket's
 * (ECONNREFUSED) or none, or CONTRACT_ASSERTION_FAILED with the assert's own
 * text for a Compact assert that failed (midnight-js's error carries a code of
 * its own, MIDNIGHT_JS_P_CONTRACT_EXECUTION_FAILED, which mn doesn't define).
 * A call the ledger refuses before it is proven (midnight-js 6's
 * MIDNIGHT_JS_C_TX_NOT_WELL_FORMED) is CONTRACT_CALL_NOT_WELL_FORMED with the ledger's reason.
 * Without it Node prints the uncaught exception with its source context, and
 * that became mn's error.
 *
 * midnight-js 5 reports a provider's failure as its own ProviderFailedError,
 * rebuilding the provider's error on `cause` with its message and nothing
 * else, so mn serve's code is lost there. The script's client for mn serve
 * keeps the last refusal it received (rpcClientCode), and a failure of the
 * providers backed by mn serve is reported as that refusal. A value the
 * compact runtime quotes in its type error (an argument's) is left out
 * (redactArgumentValues).
 */
export const SCRIPT_PRELUDE = `${TRANSPORT_FAILURE_FN}${STATE_DECODE_FAILURE_FN}${REDACT_ARGUMENTS_FN}${FAILED_ASSERTION_FN}${INVALID_ARGUMENT_FN}${PROVING_FAILURE_FN}
const SERVE_BACKED_PROVIDER_METHODS = ['balanceTx', 'submitTx'];
const fail = (e) => {
  const refusal = globalThis.mnServeRefusal;
  if (e?.name === 'ProviderFailedError' && SERVE_BACKED_PROVIDER_METHODS.includes(e.method) && refusal) e = refusal;
  const unreadable = stateDecodeFailureOf(e);
  if (unreadable !== undefined) e = Object.assign(new Error(unreadable), { code: '${CONTRACT_STATE_UNREADABLE}' });
  const assertion = failedAssertionOf(e);
  if (assertion !== undefined) e = Object.assign(new Error(assertion), { code: '${CONTRACT_ASSERTION_FAILED}' });
  if (e?.code === '${MIDNIGHT_JS_TX_NOT_WELL_FORMED}') e = Object.assign(new Error(String(e.cause?.message ?? e.message)), { code: '${CONTRACT_CALL_NOT_WELL_FORMED}' });
  const refusedArgument = invalidArgumentOf(e);
  if (refusedArgument !== undefined) e = Object.assign(new Error(refusedArgument), { code: 'INVALID_ARGS' });
  const carried = typeof e?.code === 'string' && !isTransportFailure({ code: e.code }) ? e.code : undefined;
  const code = carried ?? (isTransportFailure(e) ? 'NETWORK_ERROR' : undefined);
  const proving = provingFailureOf(e);
  const failure = { message: redactArgumentValues(String(e?.message ?? e)), ...(code === undefined ? {} : { code }), ...(proving === undefined ? {} : { proving }) };
  process.stderr.write('\\n${SCRIPT_ERROR_MARKER} ' + JSON.stringify(failure) + '\\n');
  process.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
`;

/** What a generated script reported failing with: its message, the code the failure carried, and for a failed proof what midnight-js said of it. */
export interface ScriptFailure {
  message: string;
  code?: string;
  proving?: ProvingFailure;
}

/** The failure a generated script reported (a script of an older mn reported its message alone), or its whole stderr when it reported none. */
export function scriptFailureOf(stderr: string, exitCode: number | null): ScriptFailure {
  const marked = new RegExp(`^${SCRIPT_ERROR_MARKER} (.*)$`, 'm').exec(stderr);
  if (marked) {
    let reported: unknown;
    try { reported = JSON.parse(marked[1]!); } catch { return { message: marked[1]! }; }
    if (typeof reported === 'string') return { message: reported };
    const { message, code, proving } = (reported ?? {}) as { message?: unknown; code?: unknown; proving?: unknown };
    const proved = provingFailureFromWire(proving);
    return { message: typeof message === 'string' ? message : marked[1]!, ...(typeof code === 'string' ? { code } : {}), ...(proved === undefined ? {} : { proving: proved }) };
  }
  return { message: stderr.trim() || `Script exited with code ${exitCode}` };
}

/** The last price a generated script reported for its transaction (SCRIPT_PRICED_MARKER) in `stderr`, or undefined when it reported none; throws when the line isn't a price. */
export function scriptPriceOf(stderr: string): TransactionPrice | undefined {
  const marked = [...stderr.matchAll(new RegExp(`^${SCRIPT_PRICED_MARKER} (.*)$`, 'gm'))].at(-1);
  if (marked === undefined) return undefined;
  let reported: unknown;
  try {
    reported = JSON.parse(marked[1]!);
  } catch {
    throw new Error(`A contract script reported a price that isn't JSON: ${marked[1]}`);
  }
  return transactionPriceFromWire(reported);
}

/** The message of the failure a generated script reported, or its whole stderr when it reported none. */
export function scriptFailureMessage(stderr: string, exitCode: number | null): string {
  return scriptFailureOf(stderr, exitCode).message;
}

/** A generated script failed: its message, and the code its failure carried across the process (undefined when it carried none). */
export class ContractScriptError extends Error {
  readonly code: string | undefined;
  /** For a failed proof: the circuit midnight-js named, and what its proof provider said (already redacted by midnight-js). */
  readonly proving: ProvingFailure | undefined;

  constructor({ message, code, proving }: ScriptFailure) {
    super(message);
    this.code = code;
    this.proving = proving;
    this.name = 'ContractScriptError';
    Object.setPrototypeOf(this, ContractScriptError.prototype);
  }
}

export { ContractStateBusyError };

/** A script's report of a contract state the ledger can't decode, as ContractStateUnreadableError naming the contract at `address`; any other failure as it is. */
export function namingUnreadableState(err: unknown, address: string): unknown {
  return (err as { code?: unknown } | null)?.code === CONTRACT_STATE_UNREADABLE && err instanceof Error ? new ContractStateUnreadableError(address, err.message, { cause: err }) : err;
}

/** The error a script's reported failure is: ContractStateBusyError for a store that stayed busy, else a ContractScriptError. */
export function scriptErrorOf(failure: ScriptFailure): ContractScriptError | ContractStateBusyError {
  return failure.code === CONTRACT_STATE_BUSY ? new ContractStateBusyError(failure.message) : new ContractScriptError(failure);
}

/** What every SDK set's script shares, for the engine to write it with. */
export const SCRIPT_PARTS: ScriptParts = {
  prelude: SCRIPT_PRELUDE,
  rpcClientCode,
  coerceArgFn: ARG_COERCE_FN,
  privateStateSecretFn: PRIVATE_STATE_SECRET_FN,
  privateStateStoreFn: PRIVATE_STATE_STORE_FN,
  privateStateWaitFn: PRIVATE_STATE_WAIT_FN,
  privateStateName: privateStateNameOf,
  privateStateBusyWaitMs: PRIVATE_STATE_BUSY_WAIT_MS,
  noticeMarker: SCRIPT_NOTICE_MARKER,
  pricedMarker: SCRIPT_PRICED_MARKER,
  provingMarker: SCRIPT_PROVING_MARKER,
  dryRunEnv: DRY_RUN_ENV,
  privateStateSecretEnv: PRIVATE_STATE_SECRET_ENV,
  privateStatePasswordEnv: PRIVATE_STATE_PASSWORD_ENV,
  privateStateAccountEnv: PRIVATE_STATE_ACCOUNT_ENV,
  privateStateDirEnv: PRIVATE_STATE_DIR_ENV,
  witnessCandidates: WITNESS_FILE_CANDIDATES,
  indexerUrlEnv: INDEXER_URL_ENV,
  indexerWsUrlEnv: INDEXER_WS_URL_ENV,
  contractArgsFn: CONTRACT_ARGS_FN,
  callPrivateStateFn: CALL_PRIVATE_STATE_FN,
  contractArgsFileEnv: CONTRACT_ARGS_FILE_ENV,
  heldCoinsKey: HELD_COINS_KEY,
};

// ── Script execution ──

/** What the overlay made, to undo afterwards newest first: a link, or a folder it created. */
type Made = { path: string; kind: 'link' | 'folder' };

/** The packages a script imports, where the engine's install has each, and the SDK set they are. */
type ScriptPackages = Pick<EngineContractScripts, 'packages' | 'packageFolder'> & { readonly set: string };

/**
 * The installed copy of each scope the script packages use (`@midnight-ntwrk`,
 * …), and the node_modules holding them: each only when it holds every script
 * package of its kind. An install can hoist some of an engine's packages away
 * from the rest (a workspace puts a package the engine shares with others at its root),
 * and a tree linked whole must then not stand in for the packages it lacks.
 */
function installedTrees({ packages, packageFolder }: ScriptPackages): { root: string | null; scopes: Map<string, string> } {
  const folders = new Map<string, string>();
  for (const name of packages) {
    const folder = packageFolder(name);
    if (folder !== null) folders.set(name, folder);
  }
  const scopeOf = (name: string): string => name.slice(0, name.indexOf('/'));
  const holderOf = (name: string): string | undefined => {
    const folder = folders.get(name);
    if (folder === undefined) return undefined;
    return name.startsWith('@') ? dirname(dirname(folder)) : dirname(folder);
  };
  const holders = new Set(packages.map(holderOf));
  const root = holders.size === 1 ? [...holders][0] ?? null : null;
  const scopes = new Map<string, string>();
  for (const scope of new Set(packages.filter((name) => name.startsWith('@')).map(scopeOf))) {
    const inScope = new Set(packages.filter((name) => name.startsWith(scope + '/')).map((name) => {
      const folder = folders.get(name);
      return folder === undefined ? undefined : dirname(folder);
    }));
    const only = inScope.size === 1 ? [...inScope][0] : undefined;
    if (only !== undefined) scopes.set(scope, only);
  }
  return { root, scopes };
}

/**
 * Make the script packages, and whatever else a dApp's witnesses import from
 * the same installed tree, resolvable from `userNodeModules`, finding the
 * engine's copy by name (never by walking up from this file):
 *   - a dApp with no node_modules gets a link to the node_modules holding them
 *     all, or else a folder of its own for the links below;
 *   - a dApp without one of their scopes gets a link to that whole scope, when
 *     one folder holds all of the scope's script packages;
 *   - a package still missing (in a scope the dApp has, or unscoped) is linked
 *     on its own.
 * Never replaces what the dApp has: the user may pin a version we shouldn't
 * shadow. What can't be found or linked is left out, and the script then fails
 * with Node's clear ERR_MODULE_NOT_FOUND.
 */
export function overlayScriptPackages(userNodeModules: string, scriptPackages: ScriptPackages): Made[] {
  const made: Made[] = [];
  const link = (target: string, at: string): void => {
    try {
      symlinkSync(target, at, 'dir');
      made.push({ path: at, kind: 'link' });
    } catch { /* left out: the script reports the missing package */ }
  };
  const folder = (at: string): boolean => {
    if (existsSync(at)) return true;
    try {
      mkdirSync(at);
      made.push({ path: at, kind: 'folder' });
      return true;
    } catch {
      return false;
    }
  };
  const { root, scopes } = installedTrees(scriptPackages);
  if (!existsSync(userNodeModules)) {
    if (root !== null) {
      link(root, userNodeModules);
      return made;
    }
    if (!folder(userNodeModules)) return made;
  }
  // A scope linked whole is the engine's own folder: nothing is linked inside
  // it, which would write into the engine's install.
  const linkedWhole = new Set<string>();
  for (const [scope, scopeFolder] of scopes) {
    const at = join(userNodeModules, scope);
    if (!existsSync(at)) {
      link(scopeFolder, at);
      linkedWhole.add(scope);
    }
  }
  for (const name of scriptPackages.packages) {
    const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : null;
    if (scope !== null && linkedWhole.has(scope)) continue;
    const at = join(userNodeModules, name);
    if (existsSync(at)) continue;
    const target = scriptPackages.packageFolder(name);
    if (target === null) continue;
    if (scope !== null && !folder(join(userNodeModules, scope))) continue;
    link(target, at);
  }
  return made;
}

/** Removes what overlayScriptPackages made, newest first; a folder only if it is empty again. */
export function undoOverlay(made: readonly Made[]): void {
  for (const item of made.slice().reverse()) {
    try {
      if (item.kind === 'link') unlinkSync(item.path);
      else rmdirSync(item.path);
    } catch { /* best-effort: never touch what the dApp has */ }
  }
}

/** The record, in a dApp folder, of the overlay its running scripts share: owner-only, as everything mn writes there. */
const OVERLAY_RECORD = '.mn-overlay.json';

/** Writes the overlay record 0600, tightening one an older mn wrote 0644. */
function writeOverlayRecord(record: string, held: OverlayRecord): void {
  writeFileSync(record, JSON.stringify(held), { mode: 0o600 });
  chmodSync(record, 0o600);
}
interface OverlayRecord { pids: number[]; made: Made[]; set?: string }

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/**
 * Takes a share of the dApp's overlay for this run, making it if no live run
 * holds one. Runs in one folder at once share it, so one finishing never
 * removes links another still uses; a run that died leaves its pid, which the
 * next run drops.
 */
export function acquireOverlay(dappDir: string, scriptPackages: ScriptPackages): void {
  const record = join(dappDir, OVERLAY_RECORD);
  let held: OverlayRecord | null = null;
  try { held = JSON.parse(readFileSync(record, 'utf8')) as OverlayRecord; } catch { /* none yet */ }
  const live = (held?.pids ?? []).filter(isAlive);
  // An overlay of another SDK set's packages: refused while a run uses it,
  // undone once none does (an older mn recorded no set: its packages are the rc set's).
  if (held !== null && (held.set ?? 'rc') !== scriptPackages.set) {
    if (live.length > 0) {
      throw new Error(`Another contract run in ${dappDir} uses the ${held.set ?? 'rc'} SDK set's packages, and this one needs the ${scriptPackages.set} set's. Run it when that one has finished.`);
    }
    undoOverlay(held.made);
    held = null;
  }
  const made = held !== null ? held.made : overlayScriptPackages(join(dappDir, 'node_modules'), scriptPackages);
  writeOverlayRecord(record, { pids: [...live, process.pid], made, set: scriptPackages.set });
}

/** Gives back this run's share; the last run out undoes the overlay and removes the record. */
export function releaseOverlay(dappDir: string): void {
  const record = join(dappDir, OVERLAY_RECORD);
  let held: OverlayRecord;
  try { held = JSON.parse(readFileSync(record, 'utf8')) as OverlayRecord; } catch { return; }
  const mine = held.pids.indexOf(process.pid);
  const pids = held.pids.filter((pid, at) => at !== mine && isAlive(pid));
  if (pids.length > 0) {
    writeOverlayRecord(record, { pids, made: held.made, ...(held.set === undefined ? {} : { set: held.set }) });
    return;
  }
  undoOverlay(held.made);
  try { unlinkSync(record); } catch { /* already gone */ }
}

/** A generated script to run with node, and where. */
export interface ScriptRun {
  /** Where the script file is written: its bare imports resolve from here. */
  dir: string;
  script: string;
  /** Each line the script writes to stderr, other than its marked error and notices. */
  onMessage?: (msg: string) => void;
  /** Each notice the script writes (a line marked SCRIPT_NOTICE_MARKER): the private-state store is in use and the script waits for it. */
  onNotice?: (line: string) => void;
  /** The price the script wrote for its transaction (a line marked SCRIPT_PRICED_MARKER). */
  onPriced?: (price: TransactionPrice) => void;
  /** How long the script's proof has taken, each time it says (a line marked SCRIPT_PROVING_MARKER). */
  onProving?: (elapsedMs: number) => void;
  /** Set over mn's own environment; a variable given as undefined is cleared. */
  env?: Record<string, string | undefined>;
  /** The script's working directory; `dir` when not given. */
  cwd?: string;
  /** Make mn's own SDK packages resolvable from `dir` when it lacks them. Default true. */
  overlaySdk?: boolean;
  /** The packages the script imports, and where the engine's install has each: what the overlay links. */
  packages: ScriptPackages;
  /** What the script is for: part of its (hidden, removed afterwards) file name. Default "contract". */
  label?: string;
  /** Stops the run when it aborts: the script's process is killed, and the run fails as cancelled. */
  signal?: AbortSignal;
  /** Finds the Node.js to run the script with; scriptRuntime unless given. */
  findRuntime?: () => string;
  /**
   * The script's arguments, written to a 0600 file in `dir` (under mn's state
   * root, never the dApp's folder) that its environment names
   * (CONTRACT_ARGS_FILE_ENV); the file is deleted when the script ends,
   * however it ends.
   */
  args?: { dir: string; values: readonly unknown[] };
}

// How long a cancelled script has to exit on SIGTERM before it is killed outright.
const CANCEL_GRACE_MS = 5_000;
/** Random bytes in a generated script's name, beside the pid and the time. */
const SCRIPT_NAME_RANDOM_BYTES = 4;
/** A generated script's name: its label, the pid of the mn that wrote it, the time, random hex. */
const SCRIPT_NAME = /^\.mn-contract-(\d+)-\d+-[0-9a-f]+\.mjs$/;
/** A script name of an mn before the pid was in it: the time and random hex. */
const OLD_SCRIPT_NAME = /^\.mn-contract-\d{13}-[0-9a-f]{8}\.mjs$/;
/** How old a script of an mn before the pid was in its name is when it is taken for a leftover: Node has long read it by then. */
const OLD_SCRIPT_LEFTOVER_MS = 10 * 60_000;

/**
 * Deletes the generated scripts in `dappDir` that a run killed before it could
 * clean up left (an older mn's held its arguments): one whose mn is no longer
 * running, or, named by an mn before the pid was in the name, one older than
 * ten minutes. Returns the names it deleted.
 */
export function sweepLeftoverScripts(dappDir: string, isAlive: (pid: number) => boolean = processRuns, now: number = Date.now()): string[] {
  let names: string[];
  try {
    names = readdirSync(dappDir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const current = SCRIPT_NAME.exec(name);
    let leftover = false;
    if (current !== null) {
      const pid = Number(current[1]);
      leftover = pid !== process.pid && !isAlive(pid);
    } else if (OLD_SCRIPT_NAME.test(name)) {
      try { leftover = now - statSync(join(dappDir, name)).mtimeMs > OLD_SCRIPT_LEFTOVER_MS; } catch { /* gone */ }
    }
    if (!leftover) continue;
    try {
      unlinkSync(join(dappDir, name));
      removed.push(name);
    } catch { /* already gone */ }
  }
  return removed;
}

/** No Node.js to run a generated script with: mn runs under another runtime and none is on PATH. */
export class NoNodeRuntimeError extends Error {
  readonly code = 'NO_NODE_RUNTIME';
  constructor() {
    super('Contract scripts run under Node.js, and none was found on PATH. Install Node.js 22 or later, or run mn under Node.');
    this.name = 'NoNodeRuntimeError';
    Object.setPrototypeOf(this, NoNodeRuntimeError.prototype);
  }
}

/**
 * The Node.js a generated script runs with: the one running mn, which passed
 * its version checks; or, when mn runs under another runtime (bun), the first
 * `node` on `searchPath`.
 */
export function scriptRuntime(
  runtime: { execPath: string; isNode: boolean } = { execPath: process.execPath, isNode: process.versions.bun === undefined },
  searchPath: string = process.env.PATH ?? '',
): string {
  if (runtime.isNode) return runtime.execPath;
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of searchPath.split(delimiter)) {
    if (dir && existsSync(join(dir, exe))) return join(dir, exe);
  }
  throw new NoNodeRuntimeError();
}

/** Runs a generated script and returns what it wrote to stdout. Throws its marked error when it fails. */
export async function executeScript({ dir: dappDir, script, packages, onMessage, onNotice, onPriced, onProving, env: extraEnv, cwd, overlaySdk = true, label = 'contract', signal, findRuntime = scriptRuntime, args }: ScriptRun): Promise<string> {
  throwIfCancelled(signal);
  // ESM resolution walks up from the importing file's location to find
  // node_modules; NODE_PATH does NOT work for ESM. Three different files
  // need to resolve bare imports during a deploy:
  //   1. the generated script.mjs (in dappDir)
  //   2. the user's compiled contract/index.js (under managed/<name>/)
  //   3. the user's witnesses.js (under dist/ or src/)
  // All three live somewhere under dappDir, so symlinking ours into the
  // dApp's node_modules satisfies all of them (overlayScriptPackages); the
  // last run out removes only what was made, so the dApp ends as we found it.
  // Resolved before anything is written, so a missing Node leaves the dApp as it was.
  const runtime = findRuntime();
  sweepLeftoverScripts(dappDir);
  // Unique to this run, so two at once in one directory never share a script;
  // the pid lets the next run tell a leftover of a killed one.
  const scriptPath = join(dappDir, `.mn-${label}-${process.pid}-${Date.now()}-${randomBytes(SCRIPT_NAME_RANDOM_BYTES).toString('hex')}.mjs`);
  if (overlaySdk) acquireOverlay(dappDir, packages);
  // Deleted when the script ends; one an mn killed first left is swept by the next run (writeContractArgsFile).
  let argsPath: string | undefined;
  const cleanup = () => {
    try { unlinkSync(scriptPath); } catch {}
    if (argsPath !== undefined) removeContractArgsFile(argsPath);
    // Our share of the overlay goes back; the last run out undoes it (links
    // go, never their targets; a folder we made goes only once empty).
    if (overlaySdk) releaseOverlay(dappDir);
  };
  try {
    // Owner-only, and never over a file that is there: it holds no argument, but is the user's.
    writeFileSync(scriptPath, script, { mode: 0o600, flag: 'wx' });
    if (args !== undefined) argsPath = writeContractArgsFile(args.dir, args.values);
  } catch (err) {
    cleanup();
    throw err;
  }

  return new Promise<string>((resolve, reject) => {
    const child = spawn(runtime, [scriptPath], {
      cwd: cwd ?? dappDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        ...extraEnv,
        ...(argsPath === undefined ? {} : { [CONTRACT_ARGS_FILE_ENV]: argsPath }),
      },
    });

    let stdout = '';
    // Untrimmed, so a marked error line split across two pipe reads stays whole.
    let stderrRaw = '';

    let killTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), CANCEL_GRACE_MS);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const settle = () => {
      signal?.removeEventListener('abort', cancel);
      clearTimeout(killTimer);
      cleanup();
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    // stderr by whole lines (a pipe read can cut one in two): a notice, the
    // price (said at once: mn shows it before the script goes on to prove),
    // or the script's progress.
    let partLine = '';
    let badPrice: unknown;
    const readLines = (lines: readonly string[]): void => {
      const progress: string[] = [];
      for (const line of lines) {
        if (line.startsWith(SCRIPT_NOTICE_MARKER + ' ')) {
          try { onNotice?.(String(JSON.parse(line.slice(SCRIPT_NOTICE_MARKER.length + 1)))); } catch { /* not a notice mn wrote: left out */ }
        } else if (line.startsWith(SCRIPT_PRICED_MARKER + ' ')) {
          try { onPriced?.(scriptPriceOf(line)!); } catch (err) { badPrice ??= err; }
        } else if (line.startsWith(SCRIPT_PROVING_MARKER + ' ')) {
          const elapsedMs = Number(line.slice(SCRIPT_PROVING_MARKER.length + 1));
          if (Number.isFinite(elapsedMs) && elapsedMs >= 0) onProving?.(elapsedMs);
        } else {
          progress.push(line);
        }
      }
      const message = progress.join('\n').trim();
      if (message && !message.includes(SCRIPT_ERROR_MARKER)) onMessage?.(message);
    };
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrRaw += chunk.toString();
      const lines = (partLine + chunk.toString()).split('\n');
      partLine = lines.pop()!;
      readLines(lines);
    });

    child.on('close', (code) => {
      // A last line the script ended without a newline.
      if (partLine !== '') readLines([partLine]);
      settle();
      if (signal?.aborted) {
        reject(new CancelledError());
        return;
      }
      if (code !== 0) {
        reject(scriptErrorOf(scriptFailureOf(stderrRaw, code)));
        return;
      }
      if (badPrice !== undefined) {
        reject(badPrice);
        return;
      }
      resolve(stdout.trim());
    });

    child.on('error', (err) => {
      settle();
      reject(err);
    });
  });
}
