// A flag whose value is a secret (a seed, a mnemonic, a private-state secret)
// is never taken from the command line itself: there `ps` shows it to other
// users and the shell keeps it in its history. Its value is `-`, and the secret
// is read when the command runs: asked at the terminal with nothing echoed,
// else read from the standard input (`--seed - < seed.hex`). A literal value is
// refused before anything runs. Such a flag never has a schema for agents, so
// an MCP call cannot carry a secret into the model's context.

import type { ParsedArgs } from './argv.ts';
import type { FlagDefinition } from './command-definition.ts';
import { UsageError } from './errors.ts';
import type { Prompter } from './prompter.ts';

/** The value a secret flag takes: the secret is read, not given. */
export const SECRET_FROM_INPUT = '-';

/** Where a secret flag's `-` is read from. */
export interface SecretInput {
  /** Asks at the terminal when it can. */
  readonly prompter: Prompter | null;
  /** The standard input; absent where there is none to read (an MCP server's is its protocol channel). */
  readonly readStdin?: () => string;
}

const capitalised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Replaces each secret flag's `-` in `args` with the secret read from `input`,
 * so the handler reads the flag as before. Refuses a secret given literally,
 * an empty one, `-` with nothing to read it from, and two secrets both read
 * from the standard input (it is read once). A keyword the flag names (such as
 * `legacy`) is passed through.
 */
export async function readSecretFlags(flags: readonly FlagDefinition[], args: ParsedArgs, input: SecretInput): Promise<void> {
  const given = flags.filter((flag) => flag.secret !== undefined && typeof args.flags[flag.name] === 'string');
  const interactive = input.prompter?.isInteractive() === true;
  // Without a terminal every `-` reads the standard input, which holds one input: a secret's, or another flag's (--args -).
  const fromStdin = flags.filter((flag) => (flag.secret !== undefined || flag.readsStdin === true) && args.flags[flag.name] === SECRET_FROM_INPUT);
  if (!interactive && fromStdin.filter((flag) => flag.secret !== undefined).length > 0 && fromStdin.length > 1) {
    throw new UsageError(`The standard input holds one input: give one of ${fromStdin.map((flag) => `--${flag.name}`).join(', ')} with -, and the other another way.`);
  }
  for (const flag of given) {
    const secret = flag.secret!;
    const value = args.flags[flag.name] as string;
    if (secret.keywords?.includes(value)) continue;
    if (value !== SECRET_FROM_INPUT) {
      throw new UsageError(
        `--${flag.name} takes - and reads the ${secret.what} when the command runs: on the command line it shows in ps and stays in the shell's history.\n` +
        `Run it with --${flag.name} - and type it at the prompt, or pipe it in: --${flag.name} - < file`,
      );
    }
    let read: string | null;
    if (interactive) {
      read = await input.prompter!.askSecret(`${capitalised(secret.what)}: `);
    } else if (input.readStdin !== undefined) {
      read = input.readStdin();
    } else {
      throw new UsageError(`--${flag.name} - reads the ${secret.what} from the terminal or the standard input, and there is no standard input here (an MCP server's is its protocol channel).`);
    }
    const trimmed = read?.trim() ?? '';
    if (trimmed === '') throw new UsageError(`--${flag.name} -: no ${secret.what} was given.`);
    args.flags[flag.name] = trimmed;
  }
}
