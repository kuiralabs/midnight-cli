// What a wallet operation that pays says while the engine syncs, proves and
// submits, in the words mn has always shown, and its receipt after.

import type { ProgressSteps } from '@kuiralabs/midnight-cli-core';
import { type Receipt, receiptOf, statusSourceName, type TxStatusSource } from '@kuiralabs/midnight-chain';

/** Says a sync's progress as "`label`... N%", and "`label`..." once it reaches the tip. */
export function saySyncPercent(steps: ProgressSteps, label: string, applied: number, highest: number): void {
  if (highest > 0) {
    const pct = Math.min(Math.round((applied / highest) * 100), 100);
    steps.update(pct >= 100 ? `${label}...` : `${label}... ${pct}%`);
  }
}

/** The engine's proving and submitting hooks, said as steps: the submit's wait shows its elapsed time. */
export function submitSteps(steps: ProgressSteps): { onProving(): void; onProvingTick(elapsedMs: number): void; onSubmitting(): void; onSubmittingTick(elapsedMs: number): void } {
  return {
    onProving: () => steps.update('Generating ZK proof (this may take a few minutes)...'),
    onProvingTick: (elapsedMs) => steps.update(`Generating ZK proof... ${elapsedText(elapsedMs)} elapsed (this may take a few minutes)`),
    onSubmitting: () => steps.update('Submitting and waiting for finalization (typically 12 to 30s)...'),
    onSubmittingTick: (elapsedMs) => steps.update(`Submitting and waiting for finalization... ${elapsedText(elapsedMs)} elapsed (typically 12 to 30s)`),
  };
}

/** Elapsed time as "mm:ss". */
function elapsedText(elapsedMs: number): string {
  const s = Math.floor(elapsedMs / 1000);
  return `${Math.floor(s / 60).toString().padStart(2, '0')}:${(s % 60).toString().padStart(2, '0')}`;
}

/**
 * The submitted transaction `txHash` once `source` (the network's indexer, or its UmbraDB) lists it,
 * or why it is missing; undefined, without asking, when `waitMs` is 0. Then
 * the step is done, saying `doneMessage`.
 */
export async function receiptOfSubmitted(source: TxStatusSource, txHash: string, steps: ProgressSteps, signal: AbortSignal | undefined, waitMs: number, doneMessage = 'Transaction submitted'): Promise<Receipt | undefined> {
  let receipt: Receipt | undefined;
  if (waitMs > 0) {
    steps.update(`Waiting for ${statusSourceName(source)} to list it...`);
    receipt = await receiptOf(source, txHash, signal, waitMs);
  }
  steps.done(doneMessage);
  return receipt;
}
