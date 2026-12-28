// The passkeys that approve agents' writes on mn serve's page, kept in the
// state root sealed under mn's passphrase: a process that can write ~/.midnight
// but has not the passphrase can't add a key of its own, and a changed byte
// fails to open.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureOwnerOnlyDir, FILE_MODE, openSecret, sealSecret } from '@kuiralabs/midnight-cli-core';
import type { PasskeyCredential } from './webauthn.ts';

/** Where they are kept, under the state root. */
export const PASSKEYS_FILENAME = 'passkeys.json';

/** A registered passkey: its credential, a name for it and when it was added. */
export interface RegisteredPasskey extends PasskeyCredential {
  readonly name: string;
  readonly addedAt: string;
}

const passkeysPath = (root: string): string => path.join(root, PASSKEYS_FILENAME);

/** The passkeys registered under `root`, opened with `passphrase`; none when the file isn't there. Throws WrongPassphraseError when it was changed. */
export function readPasskeys(root: string, passphrase: string): RegisteredPasskey[] {
  const file = passkeysPath(root);
  if (!fs.existsSync(file)) return [];
  const { sealed } = JSON.parse(fs.readFileSync(file, 'utf8')) as { sealed: unknown };
  return JSON.parse(openSecret(sealed, passphrase, 'serve-passkeys').toString('utf8')) as RegisteredPasskey[];
}

/** Replaces the registered passkeys with `passkeys`, sealed. */
export function writePasskeys(root: string, passphrase: string, passkeys: readonly RegisteredPasskey[]): void {
  ensureOwnerOnlyDir(root);
  const file = passkeysPath(root);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ sealed: sealSecret(Buffer.from(JSON.stringify(passkeys), 'utf8'), passphrase, 'serve-passkeys') }, null, 2) + '\n', { mode: FILE_MODE });
  fs.renameSync(temp, file);
}

/** True when any passkey file is there (whether it opens is for readPasskeys to say). */
export function hasPasskeys(root: string): boolean {
  return fs.existsSync(passkeysPath(root));
}
