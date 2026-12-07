// Which mn serve the MCP server sends its tool calls to: MN_SIGNER, else serve's default port.

import { describe, expect, it } from 'vitest';
import { DEFAULT_SERVE_PORT, UsageError } from '@kuiralabs/midnight-cli-core';
import { signerPort } from '../lib/mcp/signer-port.ts';

describe('signerPort', () => {
  it('is serve\'s default port when MN_SIGNER is unset or empty', () => {
    expect(signerPort({})).toBe(DEFAULT_SERVE_PORT);
    expect(signerPort({ MN_SIGNER: '' })).toBe(DEFAULT_SERVE_PORT);
    expect(signerPort({ MN_SIGNER: ' ' })).toBe(DEFAULT_SERVE_PORT);
  });

  it('is the port MN_SIGNER names', () => {
    expect(signerPort({ MN_SIGNER: '9940' })).toBe(9940);
    expect(signerPort({ MN_SIGNER: ' 1 ' })).toBe(1);
    expect(signerPort({ MN_SIGNER: '65535' })).toBe(65535);
  });

  it.each(['0', '65536', 'ws://127.0.0.1:9932', '99.5', '-1', 'serve'])('refuses %j, naming the variable', (given) => {
    expect(() => signerPort({ MN_SIGNER: given })).toThrow(UsageError);
    expect(() => signerPort({ MN_SIGNER: given })).toThrow(`MN_SIGNER must be the port mn serve listens on (1-65535), not "${given.trim()}"`);
  });
});
