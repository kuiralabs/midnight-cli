// Secret flags: a seed, a mnemonic or a private-state secret is never read
// from the command line itself, where ps and the shell's history keep it.
// `-` reads it at the terminal (nothing echoed) or from the standard input.

import { describe, expect, it } from 'vitest';
import { parseArgs } from '../lib/argv.ts';
import type { FlagDefinition } from '../lib/command-definition.ts';
import { UsageError } from '../lib/errors.ts';
import type { Prompter } from '../lib/prompter.ts';
import { readSecretFlags, type SecretInput } from '../lib/secret-flags.ts';

const SEED: FlagDefinition = { name: 'seed', takesValue: true, secret: { what: 'seed' }, agent: { notForAgents: 'a secret' } };
const KEY: FlagDefinition = { name: 'secret-key', takesValue: true, secret: { what: 'private-state secret', keywords: ['legacy'] }, agent: { notForAgents: 'a secret' } };
const NAME: FlagDefinition = { name: 'name', takesValue: true };
const FLAGS = [SEED, KEY, NAME];

const answering = (answer: string | null): Prompter & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    isInteractive: () => true,
    ask: () => Promise.reject(new Error('a secret is never asked with echo')),
    askSecret: (question) => { asked.push(question); return Promise.resolve(answer); },
  };
};
const noTerminal: Prompter = { isInteractive: () => false, ask: () => Promise.resolve(null), askSecret: () => Promise.resolve(null) };
const stdin = (text: string): SecretInput => ({ prompter: noTerminal, readStdin: () => text });

describe('readSecretFlags', () => {
  it('refuses a secret given on the command line, saying how to give it', async () => {
    const args = parseArgs(['wallet', 'generate', 'a', '--seed', 'ab'.repeat(32)]);
    await expect(readSecretFlags(FLAGS, args, stdin(''))).rejects.toThrow(UsageError);
    await expect(readSecretFlags(FLAGS, args, stdin(''))).rejects.toThrow(/--seed -/);
  });

  it('asks for it at the terminal, nothing echoed, with `-`', async () => {
    const prompter = answering(`  ${'cd'.repeat(32)}\n`);
    const args = parseArgs(['wallet', 'generate', 'a', '--seed', '-']);
    await readSecretFlags(FLAGS, args, { prompter, readStdin: () => { throw new Error('not read'); } });
    expect(args.flags.seed).toBe('cd'.repeat(32));
    expect(prompter.asked).toEqual(['Seed: ']);
  });

  it('reads it from the standard input with `-` when there is no terminal', async () => {
    const args = parseArgs(['balance', '--seed', '-']);
    await readSecretFlags(FLAGS, args, stdin(`${'ef'.repeat(32)}\n`));
    expect(args.flags.seed).toBe('ef'.repeat(32));
  });

  it('refuses `-` where there is no standard input to read (an MCP call)', async () => {
    const args = parseArgs(['balance', '--seed', '-']);
    await expect(readSecretFlags(FLAGS, args, { prompter: noTerminal })).rejects.toThrow(/no standard input/);
  });

  it('refuses an empty answer and an ended input', async () => {
    await expect(readSecretFlags(FLAGS, parseArgs(['balance', '--seed', '-']), stdin(' \n'))).rejects.toThrow(/no seed/);
    await expect(readSecretFlags(FLAGS, parseArgs(['balance', '--seed', '-']), { prompter: answering(null) })).rejects.toThrow(/no seed/);
  });

  it('passes a keyword the flag names through, as it is not a secret', async () => {
    const args = parseArgs(['contract', 'call', '--secret-key', 'legacy']);
    await readSecretFlags(FLAGS, args, stdin(''));
    expect(args.flags['secret-key']).toBe('legacy');
  });

  it('leaves other flags and an absent secret flag alone', async () => {
    const args = parseArgs(['wallet', 'generate', 'a', '--name', 'x']);
    await readSecretFlags(FLAGS, args, stdin(''));
    expect(args.flags).toEqual({ name: 'x' });
  });

  it('reads one input from the standard input: two secrets, or a secret and another flag reading it, cannot both take `-`', async () => {
    await expect(readSecretFlags(FLAGS, parseArgs(['x', '--seed', '-', '--secret-key', '-']), stdin('aa'))).rejects.toThrow(/one of --seed, --secret-key/);
    const withArgs = [...FLAGS, { name: 'args', takesValue: true, readsStdin: true }];
    await expect(readSecretFlags(withArgs, parseArgs(['x', '--secret-key', '-', '--args', '-']), stdin('aa'))).rejects.toThrow(/one of --secret-key, --args/);
  });

  it('asks for the secret at the terminal and leaves the standard input to the flag that reads it', async () => {
    const withArgs = [...FLAGS, { name: 'args', takesValue: true, readsStdin: true }];
    const args = parseArgs(['x', '--secret-key', '-', '--args', '-']);
    await readSecretFlags(withArgs, args, { prompter: answering('ab'.repeat(32)), readStdin: () => { throw new Error('the secret is asked, not read') } });
    expect(args.flags).toEqual({ 'secret-key': 'ab'.repeat(32), args: '-' });
  });
});
