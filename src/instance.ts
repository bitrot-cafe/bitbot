import type { APIInstance } from '@fluxerjs/core';

/*
 * Instance limits. An instance publishes only the rules that differ from Fluxer's built-in defaults
 * (`(await client.fetchInstance()).limits`), so a limit is resolved against a fallback the caller knows:
 * Fluxer's default for that key (packages/limits/src/LimitDefaults.ts in fluxerapp/fluxer). fluxer.js
 * fetches and types the rules but doesn't apply them; this does.
 */

type Limits = Pick<APIInstance['limits'], 'rules'>;

/**
 * Resolve a guild-scoped limit: `fallback`, then the unfiltered rule, then rules whose guildFeatures filter
 * matches (more specific wins, as in Fluxer's LimitResolver). User-trait rules (e.g. premium) don't apply
 * to guild limits and are skipped.
 */
export function resolveLimit(limits: Limits, key: string, fallback: number, guildFeatures: readonly string[] = []): number {
  let value = fallback;
  const matching = limits.rules
    .filter((rule) => !rule.filters?.traits?.length)
    .filter((rule) => (rule.filters?.guildFeatures ?? []).every((f) => guildFeatures.includes(f)))
    .sort((a, b) => (a.filters?.guildFeatures?.length ?? 0) - (b.filters?.guildFeatures?.length ?? 0));
  for (const rule of matching) value = rule.overrides[key] ?? value;
  return value;
}
