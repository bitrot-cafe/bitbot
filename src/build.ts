import { valid } from 'semver';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appRoot } from './config.js';

/*
 * Which build is running. Images get BITBOT_VERSION / BITBOT_COMMIT baked in by CI (see the
 * Containerfile). A dev checkout reads .git directly, which needs no git binary.
 */

const read = (path: string) => {
  try {
    return readFileSync(join(appRoot, path), 'utf8').trim();
  } catch {
    return null;
  }
};

/** HEAD's commit from .git: a detached hash, a loose ref, or an entry in packed-refs. */
function gitCommit(): string | null {
  const head = read('.git/HEAD');
  if (!head) return null;
  if (!head.startsWith('ref: ')) return head;
  const ref = head.slice(5);
  return (
    read(`.git/${ref}`) ??
    read('.git/packed-refs')
      ?.split('\n')
      .find((l) => l.endsWith(` ${ref}`))
      ?.split(' ')[0] ??
    null
  );
}

/** The version in package.json: what the plugin API version is derived from (version.ts). */
export const packageVersion: string = (() => {
  try {
    return JSON.parse(read('package.json') ?? '{}').version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * The @fluxerjs/core version installed, which plugins' declared fluxer.js ranges are checked against
 * (version.ts). Its package.json isn't exported, so it's found next to the module itself.
 */
const fluxerVersion: string = (() => {
  try {
    const entry = fileURLToPath(import.meta.resolve('@fluxerjs/core'));
    return JSON.parse(readFileSync(join(dirname(entry), '..', 'package.json'), 'utf8')).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

const commit = process.env.BITBOT_COMMIT || gitCommit() || 'unknown';

/**
 * A release image passes its version (BITBOT_VERSION, from the tag). Anything else (a branch build, a local
 * build's "unknown", a checkout) is package.json's version plus the commit: "0.6.2+3c3ef20", or "+dev".
 */
const releaseVersion = valid(process.env.BITBOT_VERSION ?? '');
const shortCommit = commit === 'unknown' ? commit : commit.slice(0, 7);

export const build = {
  /** The release version, or package.json's plus the commit (0.6.2+3c3ef20; 0.6.2+dev without one). */
  version: releaseVersion ?? `${packageVersion}+${shortCommit === 'unknown' ? 'dev' : shortCommit}`,
  /** Short commit hash, or "unknown". */
  commit: shortCommit,
  /** The fluxer.js (@fluxerjs/core) version plugins run against. */
  fluxer: fluxerVersion,
};
