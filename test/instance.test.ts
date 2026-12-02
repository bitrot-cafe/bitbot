import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveLimit } from '../src/instance.js';

test('resolveLimit: the fallback, then the unfiltered rule, then the most specific guild-feature rule; trait rules skipped', () => {
  const rule = (overrides: Record<string, number>, filters?: { traits?: string[]; guildFeatures?: string[] }) => ({
    id: 'r',
    overrides,
    filters,
  });
  const limits = {
    rules: [
      rule({ emoji_max_size: 1000 }),
      rule({ emoji_max_size: 2000 }, { guildFeatures: ['MORE_EMOJI'] }),
      rule({ emoji_max_size: 3000 }, { guildFeatures: ['MORE_EMOJI', 'VIP'] }),
      rule({ emoji_max_size: 9999 }, { traits: ['premium'] }),
    ],
  };
  assert.equal(resolveLimit({ rules: [] }, 'emoji_max_size', 512), 512);
  assert.equal(resolveLimit(limits, 'emoji_max_size', 512), 1000);
  assert.equal(resolveLimit(limits, 'emoji_max_size', 512, ['MORE_EMOJI']), 2000);
  assert.equal(resolveLimit(limits, 'emoji_max_size', 512, ['VIP', 'MORE_EMOJI']), 3000);
  assert.equal(resolveLimit(limits, 'other_key', 7, ['MORE_EMOJI']), 7);
});
