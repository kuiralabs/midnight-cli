// The `address` command, described once.

import { type CommandDefinition, NETWORK_PARAM } from '@kuiralabs/midnight-cli-core';
import { LOADS_ENGINE, RESOLVES_NETWORK } from '@kuiralabs/midnight-cli-core/commands';
import { OPENS_WALLET } from './wallet.codes.ts';

export const addressDefinition: CommandDefinition = {
  name: 'address',
  order: 50,
  flags: [
    {
      name: 'index',
      takesValue: true,
      help: ['--index <n>         Key derivation index (default: 0)'],
      agent: { type: 'string' },
    },
    {
      name: 'network',
      takesValue: true,
      help: ['--network <name>    Network for address prefix (default: resolved)'],
      agent: NETWORK_PARAM,
    },
    {
      name: 'seed',
      takesValue: true,
      help: [
        '--seed -            Derive from a seed (64 or 128 hex chars), typed at the prompt or piped in; or set MN_SEED',
      ],
      secret: { what: 'seed' },
      agent: { notForAgents: 'a secret: it would reach the model\'s context; agents name a wallet' },
    },
    {
      name: 'wallet',
      takesValue: true,
      help: ['--wallet <name>     A saved wallet to derive from instead of a seed'],
      agent: { type: 'string', description: 'A saved wallet to derive from instead of a seed' },
    },
  ],
  help: {
    description: 'Derive and display an unshielded address from a seed or a saved wallet (one of --seed, MN_SEED or --wallet is needed)',
    usage: 'midnight address (--seed - | --wallet <name>) [--network <name>] [--index <n>]',
    flags: [{ flag: 'seed' }, { flag: 'wallet' }, { flag: 'network' }, { flag: 'index' }],
    examples: [
      'midnight address --seed - --network preprod < seed.hex',
      'midnight address --seed - --index 1 < seed.hex',
      'midnight address --wallet alice --network preview',
    ],
    jsonFields: {
      address: 'Derived address (bech32m)',
      network: 'Network name',
      index: 'Key derivation index',
      path: 'BIP-44 derivation path',
    },
  },
  intro: { brief: 'Derive address from a seed or wallet', order: 4 },
  needsWalletSdk: false,
  shell: {},
  errors: { codes: [RESOLVES_NETWORK, OPENS_WALLET, LOADS_ENGINE, 'NETWORK_ERROR', 'INDEXER_QUERY_REFUSED'] },
  load: () => import('./address.ts'),
  mcp: {
    tools: [
      {
        name: 'midnight_address',
        description: 'Derive an unshielded address from a saved wallet (wallet).',
        annotations: { readOnlyHint: true, idempotentHint: true },
        params: [{ flag: 'wallet' }, { flag: 'network' }, { flag: 'index' }],
        argv: { flags: 'rest' },
        order: 8,
      },
    ],
  },
};
