// The tool runner over the shell's registry: what mn serve (the signer) runs
// an agent's tool calls with, in its own process and with its own host, so
// the passphrase it was unlocked with and its terminal are the ones a call
// uses. The checks are the ones the MCP server makes on a call.

import { type CommandRegistry, type CommandRun, needsConfirmation, type PreparedToolCall, type RegisteredTool, resolveNetworkName, toolArgv, type ToolRunner, type ToolRunOptions, UsageError } from '@kuiralabs/midnight-cli-core';
import { assertKnownParams, assertParamTypes } from './known-params.ts';
import { confirmationFor, findTool, pinConfirmedTarget, runTool } from './registry-tools.ts';

/** What every tool call is given: the host it runs in, and what a paying command pays with. */
export type ToolRunnerBase = Pick<CommandRun, 'host' | 'payer'>;

/** The registry's tool by name; INVALID_ARGS for a name no installed command defines. */
function toolNamed(registry: CommandRegistry, name: string): RegisteredTool {
  const tool = findTool(registry, name);
  if (tool === undefined) throw new UsageError(`Unknown tool: ${name}`);
  return tool;
}

/** A call's run: the base, with the call's own signal and progress. */
const callRun = (base: ToolRunnerBase, options: ToolRunOptions): CommandRun => ({
  ...base,
  ...(options.signal === undefined ? {} : { signal: options.signal }),
  ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
});

/** The network a call acts on, as the owner is told: the one given, else the saved one. */
function callNetwork(tool: RegisteredTool, params: Readonly<Record<string, unknown>>, root: string): string {
  return typeof params.network === 'string' ? params.network : resolveNetworkName({ args: toolArgv(tool, params), configDir: root });
}

/** Runs `registry`'s tools with `base`'s host and payer. */
export function createToolRunner(registry: CommandRegistry, base: ToolRunnerBase): ToolRunner {
  return {
    async prepare(name, params, options = {}) {
      const tool = toolNamed(registry, name);
      assertKnownParams(tool, params);
      assertParamTypes(tool, params);
      if (!needsConfirmation(tool, params)) return { tool: name, params: { ...params } };
      // The wallet and network are fixed now: the call runs as the ones the owner approved, whatever is active then.
      const root = base.host.paths().stateRoot;
      const pinned = pinConfirmedTarget(tool, params, root);
      const description = await confirmationFor(tool, pinned, callRun(base, options));
      return {
        tool: name,
        params: pinned,
        approval: {
          description,
          network: callNetwork(tool, pinned, root),
          ...(typeof pinned.wallet === 'string' ? { wallet: pinned.wallet } : {}),
        },
      };
    },
    async run(call: PreparedToolCall, options = {}) {
      return runTool(toolNamed(registry, call.tool), call.params, callRun(base, options));
    },
  };
}
