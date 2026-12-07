// What a shell gives a command that runs mn's MCP tools for another process
// (mn serve's mn_runTool): each call checked against its tool's schema, the
// approval it needs described, then run in this process with this host.

/** What the owner is asked to approve before a tool call runs. */
export interface ToolApproval {
  /** What the call does: what, as which wallet on which network, its cost, any endpoint other than the network's own. */
  readonly description: string;
  /** The network the call acts on: the one given, or the saved one. */
  readonly network: string;
  /** The wallet it acts as, for a tool that takes one: the one given, or the active one. */
  readonly wallet?: string;
}

/** A tool call checked and ready to run. */
export interface PreparedToolCall {
  readonly tool: string;
  /** Its parameters; for a call that needs approval, with the wallet and network pinned, so it runs as what was approved. */
  readonly params: Readonly<Record<string, unknown>>;
  /** Present when the call runs only once the owner approved it. */
  readonly approval?: ToolApproval;
}

/** A tool call's cancellation and progress. */
export interface ToolRunOptions {
  readonly signal?: AbortSignal;
  /** Each message the command's spinners say while it runs. */
  readonly onProgress?: (message: string) => void;
}

/** Runs the tools of the shell's registry in this process. */
export interface ToolRunner {
  /**
   * Checks a call: an unknown tool, or a parameter outside its schema or of
   * the wrong type, is refused (INVALID_ARGS). For a call behind
   * confirmation, its check runs, throwing what the command would, and the
   * approval it needs is described.
   */
  prepare(tool: string, params: Readonly<Record<string, unknown>>, options?: ToolRunOptions): Promise<PreparedToolCall>;
  /** Runs a prepared call and returns its JSON result. */
  run(call: PreparedToolCall, options?: ToolRunOptions): Promise<Record<string, unknown>>;
}
