// Which signer the MCP server sends its tool calls to: the mn serve on
// 127.0.0.1 at the port MN_SIGNER names, else serve's default port.

import { DEFAULT_SERVE_PORT, UsageError } from '@kuiralabs/midnight-cli-core';

/** The variable naming the signer's port. */
export const SIGNER_PORT_ENV = 'MN_SIGNER';

/** The signer's port from `env`: MN_SIGNER, or serve's default port when it is unset or empty. Refuses a value that is no port. */
export function signerPort(env: Readonly<Record<string, string | undefined>>): number {
  const given = env[SIGNER_PORT_ENV]?.trim();
  if (given === undefined || given === '') return DEFAULT_SERVE_PORT;
  const port = /^\d+$/.test(given) ? Number(given) : Number.NaN;
  if (!(port >= 1 && port <= 65535)) {
    throw new UsageError(`${SIGNER_PORT_ENV} must be the port mn serve listens on (1-65535), not "${given}"`);
  }
  return port;
}
