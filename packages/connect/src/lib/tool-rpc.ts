// mn serve as the signer: `mn_runTool` runs one of mn's MCP tools in serve's
// own process, where the owner unlocked mn, for a process on this machine
// (the MCP server). A call behind confirmation runs only once serve's approver
// said yes (tool-approvers.ts). What the tool's spinners say goes back as
// `mn_progress` notifications, and the tool stops when the connection closes.

import { APPROVAL_UNAVAILABLE_MESSAGE, createApiError, OPERATOR_REJECTED_MESSAGE, throwIfCancelled, type RpcHandler, type ToolRunner } from '@kuiralabs/midnight-cli-core';
import type { ToolApprover } from './tool-approvers.ts';

/** The method that runs a tool: params `{ name, params }`, result the tool's JSON result. */
export const RUN_TOOL_METHOD = 'mn_runTool';

/** The notification a running tool's progress is sent as: params `{ requestId, message }`. */
export const TOOL_PROGRESS_METHOD = 'mn_progress';

/** The notification that a call waits on its approval page: params `{ requestId, url }`, sent before the wait. */
export const APPROVAL_PAGE_METHOD = 'mn_approval';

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
 * one behind confirmation is put to `approver`, and refused as
 * APPROVAL_REFUSED or APPROVAL_UNAVAILABLE unless approved.
 */
export function toolRpcHandlers(runner: ToolRunner, approver: ToolApprover): Record<string, RpcHandler> {
  const runTool: RpcHandler = async (params, context) => {
    if (context.origin !== undefined) {
      throw createApiError('PermissionRejected', `${RUN_TOOL_METHOD} is answered only for a process on this machine, never a browser page (this one is from ${context.origin})`);
    }
    const call = toolParamsOf(params);
    const prepared = await runner.prepare(call.name, call.params, { ...(context.signal === undefined ? {} : { signal: context.signal }) });
    if (prepared.approval !== undefined) {
      const answer = await approver.approve({ tool: prepared.tool, ...prepared.approval }, context.signal, (url) => context.notify(APPROVAL_PAGE_METHOD, { requestId: context.requestId, url }));
      // The caller went away while the owner was asked: nothing runs.
      throwIfCancelled(context.signal);
      if (answer.answer === 'unavailable') {
        throw createApiError('PermissionRejected', `${APPROVAL_UNAVAILABLE_MESSAGE}: ${prepared.tool} needs the owner's approval, and ${answer.reason}`, 'APPROVAL_UNAVAILABLE');
      }
      if (answer.answer === 'reject') {
        const reason = answer.reason === undefined ? '' : ` (${answer.reason})`;
        throw createApiError('Rejected', `${OPERATOR_REJECTED_MESSAGE}: ${prepared.tool} was refused ${approver.where}${reason}`, 'APPROVAL_REFUSED');
      }
    }
    throwIfCancelled(context.signal);
    return runner.run(prepared, {
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      onProgress: (message) => context.notify(TOOL_PROGRESS_METHOD, { requestId: context.requestId, message }),
    });
  };
  return { [RUN_TOOL_METHOD]: runTool };
}
