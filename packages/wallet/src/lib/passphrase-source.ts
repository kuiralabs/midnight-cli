// Where a run with no terminal gets mn's passphrase: MN_PASSPHRASE (the
// value), MN_PASSPHRASE_FILE (a file only its owner can read, as Docker and
// Kubernetes secrets are mounted) or MN_PASSPHRASE_COMMAND (a command that
// prints it: macOS's `security find-generic-password -w`, `pass`, 1Password's
// `op read`). One of them at most: two would leave unsaid which one counts.
// What a file or a command gives is never shown, in a message or anywhere else.

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { PASSPHRASE_COMMAND_ENV, PASSPHRASE_ENV, PASSPHRASE_FILE_ENV, type Settings, UsageError } from '@kuiralabs/midnight-cli-core';

/** How long a passphrase command may take: a keychain may ask the person first. */
const COMMAND_TIMEOUT_MS = 120_000;

/** A file's or a command's output without the one line ending it ends with: a passphrase may hold other spaces. */
const withoutLineEnd = (text: string): string => text.replace(/\r?\n$/, '');

function fromFile(file: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    throw new UsageError(`Can't read ${PASSPHRASE_FILE_ENV} ${file}${typeof code === 'string' ? ` (${code})` : ''}: name a file holding mn's passphrase.`);
  }
  if (!stat.isFile()) throw new UsageError(`${PASSPHRASE_FILE_ENV} ${file} is not a file: name a file holding mn's passphrase.`);
  // Windows keeps no such mode bits; there the file's ACL is the guard.
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new UsageError(`${PASSPHRASE_FILE_ENV} ${file} can be read by other users: make it its owner's alone (chmod 600 ${file}).`);
  }
  const passphrase = withoutLineEnd(fs.readFileSync(file, 'utf8'));
  if (passphrase === '') throw new UsageError(`${PASSPHRASE_FILE_ENV} ${file} is empty: it should hold mn's passphrase.`);
  return passphrase;
}

function fromCommand(command: string): string {
  // Its standard input is never this process's: under the MCP server that is the protocol channel.
  const [shell, flags] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c']] : ['/bin/sh', ['-c']];
  let output: string;
  try {
    output = execFileSync(shell, [...flags, command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: COMMAND_TIMEOUT_MS, windowsHide: true });
  } catch (err) {
    const { status, signal, stderr } = err as { status?: number | null; signal?: string | null; stderr?: unknown };
    const why = signal ? `was stopped (${signal})` : typeof status === 'number' ? `exited with ${status}` : 'could not run';
    const said = typeof stderr === 'string' ? stderr.trim().split('\n')[0] : '';
    throw new UsageError(`${PASSPHRASE_COMMAND_ENV} ${why}${said ? `: ${said}` : ''}. It should print mn's passphrase.`);
  }
  const passphrase = withoutLineEnd(output);
  if (passphrase === '') throw new UsageError(`${PASSPHRASE_COMMAND_ENV} printed nothing: it should print mn's passphrase.`);
  return passphrase;
}

/**
 * mn's passphrase from the settings, or undefined when none of the three
 * names it. Refuses two or three set at once, a file other users can read, an
 * empty one, and a command that fails or prints nothing.
 */
export function configuredPassphrase(settings: Pick<Settings, 'passphrase' | 'passphraseFile' | 'passphraseCommand'>): string | undefined {
  const given = ([
    [PASSPHRASE_ENV, settings.passphrase],
    [PASSPHRASE_FILE_ENV, settings.passphraseFile],
    [PASSPHRASE_COMMAND_ENV, settings.passphraseCommand],
  ] as const).filter(([, value]) => value !== undefined && value !== '');
  if (given.length > 1) throw new UsageError(`Set one of ${given.map(([name]) => name).join(', ')}, not ${given.length}: each names mn's passphrase.`);
  if (settings.passphrase) return settings.passphrase;
  if (settings.passphraseFile) return fromFile(settings.passphraseFile);
  if (settings.passphraseCommand) return fromCommand(settings.passphraseCommand);
  return undefined;
}
