// A contract call the ledger refuses before it is proven. midnight-js 6 checks
// every call's transaction against the ledger's rules (its wellFormed, with no
// chain state) before proving it, and throws TxNotWellFormedError with the
// ledger's reason on `cause`. A generated script reports it with
// CONTRACT_CALL_NOT_WELL_FORMED and that reason (SCRIPT_PRELUDE), and the
// runner names the contract and the circuit.

/** midnight-js 6's code for a call the ledger refuses before it is proven (its TxNotWellFormedError). */
export const MIDNIGHT_JS_TX_NOT_WELL_FORMED = 'MIDNIGHT_JS_C_TX_NOT_WELL_FORMED';

/** The code a script reports that refusal with, its message the ledger's reason. */
export const CONTRACT_CALL_NOT_WELL_FORMED = 'CONTRACT_CALL_NOT_WELL_FORMED';

/** The ledger refused the transaction a contract call built, before it was proven: nothing was proven, sent or paid. */
export class ContractCallNotWellFormedError extends Error {
  readonly code = 'CONTRACT_CALL_NOT_WELL_FORMED';
  /** The contract's name. */
  readonly contract: string;
  /** The circuit called. */
  readonly circuit: string;
  /** The ledger's reason, in its words. */
  readonly reason: string;

  constructor(contract: string, circuit: string, reason: string, options?: ErrorOptions) {
    super(
      `The ledger refuses the transaction ${contract}'s circuit ${circuit} built: ${reason}\n` +
      'Nothing was proven, sent or paid: the transaction is checked against the ledger\'s rules before its proof is made.',
      options,
    );
    this.name = 'ContractCallNotWellFormedError';
    this.contract = contract;
    this.circuit = circuit;
    this.reason = reason;
    Object.setPrototypeOf(this, ContractCallNotWellFormedError.prototype);
  }
}

/** A script's report of a call the ledger refused before proving, as ContractCallNotWellFormedError naming the contract and the circuit; any other failure as it is. */
export function namingNotWellFormedCall(err: unknown, contract: string, circuit: string): unknown {
  return (err as { code?: unknown } | null)?.code === CONTRACT_CALL_NOT_WELL_FORMED && err instanceof Error
    ? new ContractCallNotWellFormedError(contract, circuit, err.message, { cause: err })
    : err;
}
