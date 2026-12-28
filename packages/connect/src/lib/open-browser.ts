// Opens a page of mn serve in the person's default browser, where the platform
// has a way to; the caller prints the URL too, so nothing depends on it.

import { spawn } from 'node:child_process';

/** Opens `url` in the default browser, if this platform has a way; the URL is printed either way. */
export function openBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    const child = spawn(command, args as string[], { stdio: 'ignore', detached: true });
    child.on('error', () => { /* no browser opener: the printed URL is enough */ });
    child.unref();
  } catch { /* as above */ }
}
