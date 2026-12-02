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
 * The @fluxerjs/core version installed: its major is part of the plugin API (plugins get the library as
 * bot.fluxer). Its package.json isn't exported, so it's found next to the module itself.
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

export const build = {
  /** Release version from the image tag, or package.json's (+dev) in a checkout. */
  version: process.env.BITBOT_VERSION || `${packageVersion}+dev`,
  /** Short commit hash, or "unknown". */
  commit: commit === 'unknown' ? commit : commit.slice(0, 7),
  /** The fluxer.js (@fluxerjs/core) version plugins run against. */
  fluxer: fluxerVersion,
};
