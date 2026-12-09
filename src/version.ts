import { satisfies, valid, validRange } from 'semver';
import { build, packageVersion } from './build.js';

/*
 * Plugin API version: the bot's own major.minor (package.json), so the two can't drift. Plugins declare
 * the version they need in their package.json:
 *   { "bitbot": { "api": "0.3" } }   →  needs 0.3 or later, within the same major
 * Within a major, a minor release only adds to the API; a new major may break plugins. While on 0.x,
 * anything may change in any minor (unstable, best effort): the check still only compares majors and
 * minors, so an older 0.x plugin loads and may need updating.
 */
export const API_VERSION = packageVersion.split('.').slice(0, 2).join('.');

export type ApiCheck = { status: 'ok' } | { status: 'incompatible'; reason: string };

/** A bot API version as plugins declare it: "major.minor". */
export const API_PATTERN = /^\d{1,4}\.\d{1,4}$/;
/** Longest fluxer.js range a plugin may declare (it's shown in prompts and embeds). */
export const FLUXER_RANGE_MAX = 64;

const parse = (v: string) => {
  const m = API_PATTERN.exec(v.trim()) ? v.trim().split('.') : null;
  return m ? { major: Number(m[0]), minor: Number(m[1]) } : null;
};

/**
 * Can a plugin needing `required` run on this bot? Compatible: same major, and our minor is at least theirs.
 * Required: a plugin that doesn't say which API it was written for can't be checked, so it isn't loaded.
 * Reasons never quote what the plugin wrote (parseMeta has checked its shape already).
 */
export function checkApiVersion(required: string | undefined, current = API_VERSION): ApiCheck {
  if (required === undefined) {
    return { status: 'incompatible', reason: 'doesn\'t declare the bot API version it was written for ("bitbot": { "api": "x.y" })' };
  }
  const need = parse(required);
  if (!need) return { status: 'incompatible', reason: "doesn't declare a valid bot API version (expected major.minor, e.g. 0.6)" };
  const have = parse(current)!;
  if (need.major !== have.major || need.minor > have.minor) {
    return { status: 'incompatible', reason: `needs bot API ${required}; this bot has ${current}` };
  }
  return { status: 'ok' };
}

/**
 * Can a plugin declaring the fluxer.js range `range` run on this bot's fluxer.js (`installed`)? fluxer.js
 * is a second version, separate from the bot API: a plugin states which fluxer.js versions it works with
 * as a semver range ("3", "3 || 4", ">=3.4 <5"). Required: the context hands plugins fluxer.js objects, so
 * "not declared" can't mean "not affected". Pre-releases of fluxer.js count as in range. If the bot can't
 * read its own fluxer.js version, nothing can be checked against it, so nothing loads (DEBUG aside).
 */
export function checkFluxerRange(range: string | undefined, installed = build.fluxer): ApiCheck {
  if (range === undefined) {
    return { status: 'incompatible', reason: 'doesn\'t declare the fluxer.js versions it works with ("bitbot": { "fluxer": "3" })' };
  }
  if (!validFluxerRange(range)) return { status: 'incompatible', reason: "doesn't declare a valid fluxer.js version range" };
  if (valid(installed) === null) {
    return {
      status: 'incompatible',
      reason: "this bot couldn't read its own fluxer.js version, so no plugin can be checked against it",
    };
  }
  if (!satisfies(installed, range, { includePrerelease: true })) {
    return { status: 'incompatible', reason: `built for fluxer.js \`${range}\`, this bot has fluxer.js ${installed}` };
  }
  return { status: 'ok' };
}

/** A fluxer.js range a plugin may declare: a valid semver range, short, on one line, without backticks. */
export const validFluxerRange = (range: string) =>
  range.length <= FLUXER_RANGE_MAX && !/[\p{Cc}\u2028\u2029`]/u.test(range) && validRange(range) !== null;
