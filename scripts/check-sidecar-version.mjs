// Refuse a release that would ship an old sidecar: the release publishes a dust-sync platform
// package only when its version is not on npm yet, so a sidecar change without a version bump
// leaves mn pinned to the binary built before the change. Needs the full history (fetch-depth 0).
//
//   node scripts/check-sidecar-version.mjs

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SIDECAR_SOURCE = 'sidecar/dust-sync';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const published = (name, version) => {
  try {
    execFileSync('npm', ['view', `${name}@${version}`, 'version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
};

const stale = [];
for (const dir of readdirSync('packages').filter((d) => d.startsWith('dust-sync-'))) {
  const manifestPath = join('packages', dir, 'package.json');
  const { name, version } = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!published(name, version)) continue;
  const versionSetAt = git('log', '-1', '--format=%H', '-G"version"', '--', manifestPath);
  const changed = git('diff', '--name-only', versionSetAt, 'HEAD', '--', SIDECAR_SOURCE);
  if (changed) stale.push(`${name}@${version} is on npm, and ${SIDECAR_SOURCE} changed since its version was set (${versionSetAt.slice(0, 7)}): ${changed.split('\n').join(', ')}`);
}

if (stale.length > 0) {
  for (const line of stale) console.error(line);
  console.error('Bump the version of every packages/dust-sync-* package, so the release publishes the sidecar it builds.');
  process.exit(1);
}
console.log('The dust-sync platform packages are new on npm, or the sidecar has not changed since they were published');
