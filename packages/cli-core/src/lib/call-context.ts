// One call, one context. Every handler gets the
// context of its call: its cancellation signal, where its output goes, its
// progress, its diagnostics, where the SDK's warnings go, its configuration,
// and the payer and protectors its caller gives. Nothing about a call lives in
// a module global, so two calls in one process cannot mix. The context reaches
// libraries as explicit parameters, never as ambient per-call storage; the one
// exception is the host's process guard, which tags the SDK's noise with the
// call that raised it (core's "./process", process/sdk-process-guard.ts).
//
// The CLI builds one from the process's streams, its signal and --verbose
// (runCommand, lib/run-command.ts); the MCP server builds one per request
// (captureCommand, the same module).

import { hasFlag, isVerbose, type ParsedArgs } from './argv.ts';
import { CancelledError } from './errors.ts';
import { resolveNetworkName } from './resolve-network.ts';
import type { Payer } from './payer.ts';
import type { Settings } from './settings.ts';
import type { HostPaths } from './state-root.ts';
import type { Host } from './host.ts';
import type { ToolRunner } from './tool-runner.ts';
import { verboseLine } from './verbose.ts';
import { createSdkWarningRouter, type CallSdkWarnings } from './sdk-warnings.ts';
import { createProgress, type Progress, type ProgressReport } from '../ui/spinner.ts';

/** Where a call's output goes. */
export interface CallOutput {
  /**
   * The call's JSON result. A call has one: a second throws. The CLI writes it
   * at once as one line on stdout; the MCP server keeps it as the tool's result.
   */
  result(data: Readonly<Record<string, unknown>>): void;
  /** Text for the person, as the CLI prints on stdout. The MCP server sends it to its stderr, never the protocol channel. */
  stdout(text: string): void;
  /** Text for the person beside the result (progress, warnings): stderr, for the CLI and the MCP server alike. */
  stderr(text: string): void;
}

/** A call's progress: the spinners of its steps, what they say to the caller, and which one runs now. Its own per call. */
export type CallProgress = Progress;

/** A call's diagnostics: whether it is verbose, and where its lines go. */
export interface CallDiagnostics {
  /** --verbose was given. */
  readonly isVerbose: boolean;
  /** One timestamped diagnostic line; shown only when verbose. */
  line(phase: string, message: string): void;
}

export type { CallSdkWarnings } from './sdk-warnings.ts';

/** A call's configuration, read when the call starts (set by the host). */
export interface CallConfig {
  readonly settings: Settings;
  readonly paths: HostPaths;
}

/**
 * The context of one call. `Protector` is what `wallet protect` runs (the
 * wallet package defines it); other commands never look at it.
 */
export interface CallContext<Protector = unknown> {
  /** The call's cancellation, always present. */
  readonly signal: AbortSignal;
  readonly output: CallOutput;
  readonly progress: CallProgress;
  readonly diagnostics: CallDiagnostics;
  readonly sdkWarnings: CallSdkWarnings;
  readonly config: CallConfig;
  /** The host the call runs in: what its libraries are given. */
  readonly host: Host;
  /** What a command that submits a transaction pays with, when its caller gives one. */
  readonly payer?: Payer;
  /** What `wallet protect` seals besides the wallets, when its caller gives them. */
  readonly protectors?: readonly Protector[];
  /** What runs the registry's MCP tools in this process (serve's mn_runTool), when its caller gives it. */
  readonly tools?: ToolRunner;
  /**
   * A notice for the person about this call (a fallback taken, something
   * moved, a note on what was asked): a line on stderr; with --json, one of
   * the result's `warnings` instead. The host's notices given while the call
   * runs are its warnings too.
   */
  warn(message: string): void;
}

/** What a handler may return: the exit code its call ends with, which the shell sets. */
export interface CommandOutcome {
  readonly exitCode: number;
}

/** A command's handler. */
export type CommandHandler<Protector = unknown> = (args: ParsedArgs, ctx: CallContext<Protector>) => Promise<CommandOutcome | void>;

/** Thrown when a call writes a second result: a call has one. */
export class SecondResultError extends Error {
  constructor() {
    super('This call already wrote its result: a call has one.');
    this.name = 'SecondResultError';
    Object.setPrototypeOf(this, SecondResultError.prototype);
  }
}

/** A call's output over `sink`: one result at most, each piece passed on as it comes. */
export function callOutput(sink: CallOutput): CallOutput {
  let hasResult = false;
  return {
    result(data) {
      if (hasResult) throw new SecondResultError();
      hasResult = true;
      sink.result(data);
    },
    stdout: (text) => sink.stdout(text),
    stderr: (text) => sink.stderr(text),
  };
}

/** Diagnostics that show their lines through `write` when the call is verbose. */
export function callDiagnostics(verbose: boolean, write: (line: string) => void): CallDiagnostics {
  return {
    isVerbose: verbose,
    line(phase, message) {
      if (verbose) write(verboseLine(phase, message));
    },
  };
}

/** What a runner gives a call; the rest of its context comes from the host. */
export interface CallParts<Protector = unknown> {
  /** The host the call runs in. */
  readonly host: Host;
  readonly args: ParsedArgs;
  readonly signal: AbortSignal;
  readonly output: CallOutput;
  /** Where what the call's spinners say goes besides the terminal (the MCP server's progress notifications); none for the CLI. */
  readonly onProgress?: ProgressReport;
  /** Where the call's SDK warnings go, from the router of the host that runs it; none: a call of its own, which no host's filters report to. */
  readonly sdkWarnings?: CallSdkWarnings;
  readonly payer?: Payer;
  readonly protectors?: readonly Protector[];
  readonly tools?: ToolRunner;
}

/** A notice as a JSON warning: its words, without colour or the indent it is shown with. */
const warningText = (line: string): string => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();

/** The context of one call, from what its runner gives. */
export function createCallContext<Protector = unknown>(parts: CallParts<Protector>): CallContext<Protector> {
  // With --json, the call's notices are its result's warnings; without, they are shown on stderr as they come.
  const jsonMode = hasFlag(parts.args, 'json');
  const warnings: string[] = [];
  const keep = (line: string): void => {
    const text = warningText(line);
    if (text !== '') warnings.push(text);
  };
  const output = callOutput(parts.output);
  // A diagnostic line (--verbose) goes through the host's notices but is no warning.
  let writingDiagnostic = false;
  const diagnosticSink = (line: string): void => {
    writingDiagnostic = true;
    try { parts.host.notice(line); } finally { writingDiagnostic = false; }
  };
  const ctx: CallContext<Protector> = {
    signal: parts.signal,
    output: {
      // The warnings given before the result go with it, present only when there are some.
      result: (data) => output.result(warnings.length === 0 ? data : { ...data, warnings: [...warnings] }),
      stdout: output.stdout,
      stderr: output.stderr,
    },
    // A command's spinners draw through the call's stderr: mn's is the process's, a program's is its own.
    progress: createProgress(parts.onProgress, (text) => parts.output.stderr(text)),
    diagnostics: callDiagnostics(isVerbose(parts.args), diagnosticSink),
    sdkWarnings: parts.sdkWarnings ?? createSdkWarningRouter().openCall().warnings,
    config: { settings: parts.host.settings(), paths: parts.host.paths() },
    host: parts.host,
    ...(parts.payer === undefined ? {} : { payer: parts.payer }),
    ...(parts.protectors === undefined ? {} : { protectors: parts.protectors }),
    ...(parts.tools === undefined ? {} : { tools: parts.tools }),
    warn(message) {
      if (jsonMode) keep(message);
      else parts.output.stderr(message.endsWith('\n') ? message : `${message}\n`);
    },
  };
  // With --json, the host's notices while the call runs are kept as its warnings.
  if (jsonMode) parts.host.collectNotices(ctx.sdkWarnings, (line) => { if (!writingDiagnostic) keep(line); });
  return ctx;
}

/** Runs `handler` for the call; a call already cancelled never starts. */
export async function runHandler<Protector>(handler: CommandHandler<Protector>, args: ParsedArgs, ctx: CallContext<Protector>): Promise<CommandOutcome | void> {
  if (ctx.signal.aborted) throw new CancelledError();
  try {
    ctx.host.engines.prefer(resolveNetworkName({ args, configDir: ctx.config.paths.stateRoot }));
  } catch { /* an invalid --network: the command says so */ }
  return handler(args, ctx);
}
