// The error codes the connect package owns.

import { defineCodes, EXIT_GENERAL_ERROR } from '@kuiralabs/midnight-cli-core';

export const connectCodes = defineCodes([
  { code: 'SERVE_PORT_IN_USE', exitCode: EXIT_GENERAL_ERROR, order: 315, summary: 'The port mn serve was to use is taken by a process that can\'t serve this command (another program, or an mn serve for another network, chain or wallet).', recovery: 'The message names the port and how to find the process on it: ask the user to stop that process, or run on another port.' },
  { code: 'APPROVAL_UNAVAILABLE', exitCode: EXIT_GENERAL_ERROR, order: 316, summary: 'A request to mn serve needed approval and nobody could be asked: the serve has no terminal and was not started to approve it without asking.', recovery: 'For an MCP tool call, ask the user to run mn serve at a terminal: only a person there approves an agent\'s write. For a dApp\'s request, ask the user to restart mn serve with --approve-all (or --approve-fees for a wallet that only pays an agent\'s Dust fee), or to run it at a terminal.' },
  { code: 'APPROVAL_REFUSED', exitCode: EXIT_GENERAL_ERROR, order: 317, summary: 'The owner refused the tool call at mn serve\'s terminal: nothing ran.', recovery: 'Don\'t retry it unchanged: ask the user what they want instead.' },
  { code: 'SIGNER_NOT_RUNNING', exitCode: EXIT_GENERAL_ERROR, order: 318, summary: 'No mn serve that runs tools answers on the signer\'s port (MN_SIGNER, default 9932): mn\'s tools run there, where the owner unlocked mn and approves each write.', recovery: 'Ask the user to start `mn serve` at a terminal (with --port when MN_SIGNER names another port), then call again.' },
]);
