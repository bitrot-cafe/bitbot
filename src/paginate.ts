import type { EmbedBuilder } from '@fluxerjs/core';
import type { Caller } from './context.js';
import { Engine } from './menu.js';

/*
 * Reaction paging for the core's embed replies, on the menu engine (menu.ts): ⬅️ / ➡️ turn the page, for
 * whoever ran the command. The embed carries its own hint (`render` is told whether reactions work).
 */

/** Split items into pages of `size` (at least one page, possibly empty). */
export function chunk<T>(items: T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += size) pages.push(items.slice(i, i + size));
  return pages.length ? pages : [[]];
}

/**
 * Reply with `render(page)` and let whoever ran the command page through `count` pages. `render` gets the page index
 * and whether reactions work, for its footer hint. Starts at `start` (0-based, clamped).
 */
export async function paginate(
  caller: Pick<Caller, 'client' | 'reply' | 'user'>,
  count: number,
  render: (page: number, reactions: boolean) => EmbedBuilder,
  { start = 0, timeoutMs = 120_000 } = {},
) {
  let reactions = count > 1;
  const menu = new Engine({
    client: caller.client,
    send: (c) => caller.reply(c),
    mayAnswer: (userId) => userId === caller.user.id,
    timeout: timeoutMs,
    botId: caller.client.user?.id,
  });
  const message = await menu.pages({ count, render: (page) => ({ embeds: [render(page, reactions)] }) }, { start, line: () => null });
  // No Add Reactions here: say how to page instead.
  if (menu.ended === 'unusable' && message) {
    reactions = false;
    await message.edit({ content: '', embeds: [render(Math.min(Math.max(start, 0), count - 1), false)] }).catch(() => {});
  }
  return message!;
}
