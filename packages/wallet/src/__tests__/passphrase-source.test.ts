// MN_PASSPHRASE_FILE and MN_PASSPHRASE_COMMAND: mn's passphrase from a file
// only its owner can read, or from a command that prints it, so it needn't sit
// in an MCP server's configuration or a script's environment.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UsageError } from '@kuiralabs/midnight-cli-core';
import { configuredPassphrase } from '../lib/passphrase-source.ts';

const none = { passphrase: undefined, passphraseFile: undefined, passphraseCommand: undefined };
let dir: string;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-passphrase-source-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const fileWith = (text: string, mode = 0o600): string => {
  const file = path.join(dir, 'passphrase');
  fs.writeFileSync(file, text, { mode });
  fs.chmodSync(file, mode);
  return file;
};

describe('configuredPassphrase', () => {
  it('is undefined when nothing names it', () => {
    expect(configuredPassphrase(none)).toBeUndefined();
  });

  it('takes MN_PASSPHRASE as it is', () => {
    expect(configuredPassphrase({ ...none, passphrase: 'a passphrase here' })).toBe('a passphrase here');
  });

  it('reads a file only its owner can read, without its line ending, keeping other spaces', () => {
    expect(configuredPassphrase({ ...none, passphraseFile: fileWith(' two words \n') })).toBe(' two words ');
  });

  it.skipIf(process.platform === 'win32')('refuses a file other users can read, naming the fix, and never shows what it holds', () => {
    const file = fileWith('secret passphrase 1', 0o644);
    expect(() => configuredPassphrase({ ...none, passphraseFile: file })).toThrow(UsageError);
    try { configuredPassphrase({ ...none, passphraseFile: file }); } catch (err) {
      expect((err as Error).message).toContain(`chmod 600 ${file}`);
      expect((err as Error).message).not.toContain('secret passphrase 1');
    }
  });

  it('refuses a missing file, a folder and an empty file', () => {
    expect(() => configuredPassphrase({ ...none, passphraseFile: path.join(dir, 'nope') })).toThrow(/Can't read MN_PASSPHRASE_FILE .*ENOENT/);
    expect(() => configuredPassphrase({ ...none, passphraseFile: dir })).toThrow(/is not a file/);
    expect(() => configuredPassphrase({ ...none, passphraseFile: fileWith('\n') })).toThrow(/is empty/);
  });

  it.skipIf(process.platform === 'win32')('takes what a command prints, without its line ending', () => {
    expect(configuredPassphrase({ ...none, passphraseCommand: "printf 'from a keychain\\n'" })).toBe('from a keychain');
  });

  it.skipIf(process.platform === 'win32')('refuses a command that fails, saying how and its first error line, and one that prints nothing', () => {
    expect(() => configuredPassphrase({ ...none, passphraseCommand: 'echo locked >&2; exit 3' })).toThrow('MN_PASSPHRASE_COMMAND exited with 3: locked. It should print');
    expect(() => configuredPassphrase({ ...none, passphraseCommand: 'true' })).toThrow(/printed nothing/);
  });

  it.skipIf(process.platform === 'win32')('gives the command no standard input to read: an MCP server\'s is its protocol channel', () => {
    expect(configuredPassphrase({ ...none, passphraseCommand: 'cat; printf done' })).toBe('done');
  });

  it('refuses two sources at once, naming them', () => {
    expect(() => configuredPassphrase({ passphrase: 'x'.repeat(12), passphraseFile: fileWith('y'.repeat(12)), passphraseCommand: undefined }))
      .toThrow('Set one of MN_PASSPHRASE, MN_PASSPHRASE_FILE, not 2');
  });
});
