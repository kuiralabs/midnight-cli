// mn serve as the signer: `mn_runTool` runs one of mn's MCP tools in serve's
// own process, where the owner unlocked mn, for a process on this machine
// (the MCP server). A call behind confirmation runs only once the owner
// approved it at serve's terminal. What the tool's spinners say goes back as
// `mn_progress` notifications, and the tool stops when the connection closes.

import { APPROVAL_UNAVAILABLE_MESSAGE, createApiError, OPERATOR_REJECTED_MESSAGE, throwIfCancelled, type Host, type RpcHandler, type ToolApproval, type ToolRunner } from '@kuiralabs/midnight-cli-core';
import { promptApproval, type ApprovalResult } from '@kuiralabs/midnight-cli-core/engine';

/** The method that runs a tool: params `{ name, params }`, result the tool's JSON result. */
export const RUN_TOOL_METHOD = 'mn_runTool';

/** The notification a running tool's progress is sent as: params `{ requestId, message }`. */
export const TOOL_PROGRESS_METHOD = 'mn_progress';

/** What the owner is asked about a tool call. */
export interface ToolApprovalRequest extends ToolApproval {
  readonly tool: string;
}

/** Who answers a tool call's approval: approved, refused, or nobody could be asked. */
export type ToolApprover = (request: ToolApprovalRequest) => Promise<ApprovalResult>;

/** The approver at the host's terminal: the tool, its network and wallet, and what it does. No prompter (no terminal): unavailable. */
export function terminalToolApprover(host: Pick<Host, 'prompter' | 'notice'>): ToolApprover {
  return (request) => promptApproval({
    method: request.tool,
    network: request.network,
    details: [
      ...(request.wallet === undefined ? [] : [{ label: 'Wallet', value: request.wallet }]),
      { label: 'Request', value: request.description },
    ],
    agentTool: true,
  }, { prompter: host.prompter, notice: host.notice });
}

/** The parameters of a call, or a refusal when they are not an object. */
function toolParamsOf(params: Record<string, unknown>): { name: string; params: Record<string, unknown> } {
  const { name, params: given } = params;
  if (typeof name !== 'string' || name === '') {
    throw createApiError('InvalidRequest', `${RUN_TOOL_METHOD} needs the tool's name`, 'INVALID_ARGS');
  }
  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) {
    throw createApiError('InvalidRequest', `${RUN_TOOL_METHOD}'s params must be an object of the tool's parameters`, 'INVALID_ARGS');
  }
  return { name, params: (given ?? {}) as Record<string, unknown> };
}

/**
 * The `mn_runTool` handler over `runner`. Refused to a browser page, whatever
 * origins the server allows: only a process on this machine runs tools. The
 * call is checked first (its errors cross as they are, with their mn code);
 * one behind confirmation is put to `approve`, and refused as
 * APPROVAL_REFUSED or APPROVAL_UNAVAILABLE unless approved.
 */
export function toolRpcHandlers(runner: ToolRunner, approve: ToolApprover): Record<string, RpcHandler> {
  const runTool: RpcHandler = async (params, context) => {
    if (context.origin !== undefined) {
      throw createApiError('PermissionRejected', `${RUN_TOOL_METHOD} is answered only for a process on this machine, never a browser page (this one is from ${context.origin})`);
    }
    const call = toolParamsOf(params);
    const prepared = await runner.prepare(call.name, call.params, { ...(context.signal === undefined ? {} : { signal: context.signal }) });
    if (prepared.approval !== undefined) {
      const answer = await approve({ tool: prepared.tool, ...prepared.approval });
      if (answer === 'unavailable') {
        throw createApiError('PermissionRejected', `${APPROVAL_UNAVAILABLE_MESSAGE}: ${prepared.tool} needs the owner's approval, and mn serve has no terminal to ask at. Ask the user to run mn serve at a terminal.`, 'APPROVAL_UNAVAILABLE');
      }
      if (answer === 'reject') {
        throw createApiError('Rejected', `${OPERATOR_REJECTED_MESSAGE}: ${prepared.tool} was refused at mn serve's terminal`, 'APPROVAL_REFUSED');
      }
    }
    // The caller went away while the owner was asked: nothing runs.
    throwIfCancelled(context.signal);
    return runner.run(prepared, {
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      onProgress: (message) => context.notify(TOOL_PROGRESS_METHOD, { requestId: context.requestId, message }),
    });
  };
  return { [RUN_TOOL_METHOD]: runTool };
}
