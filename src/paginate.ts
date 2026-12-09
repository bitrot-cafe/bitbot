import type { EmbedBuilder } from '@fluxerjs/core';
import type { Caller } from './context.js';
import { onReactions, sameEmoji } from './reactions.js';

/*
 * Reaction paging for an embed reply: ⬅️ / ➡️ turn the page, for whoever ran the command. Adding or
 * removing either reaction counts as a press, so it works without permission to clear the user's
 * reactions.
 */

const PREV = '⬅️';
const NEXT = '➡️';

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
  let page = Math.min(Math.max(start, 0), count - 1);
  const reply = await caller.reply({ embeds: [render(page, count > 1)] });
  if (count < 2) return reply;
  try {
    await reply.react(PREV);
    await reply.react(NEXT);
  } catch {
    // No Add Reactions here: say how to page instead.
    await reply.edit({ embeds: [render(page, false)] }).catch(() => {});
    return reply;
  }

  const stop = onReactions(
    caller.client,
    reply.id,
    (userId, emoji) => {
      if (userId !== caller.user.id) return;
      const step = sameEmoji(emoji, NEXT) ? 1 : sameEmoji(emoji, PREV) ? -1 : 0;
      if (!step) return;
      page = (page + step + count) % count;
      reply.edit({ embeds: [render(page, true)] }).catch(() => {});
    },
    { removals: true },
  );
  setTimeout(() => {
    stop();
    reply.removeAllReactions().catch(() => {});
  }, timeoutMs).unref();
  return reply;
}
