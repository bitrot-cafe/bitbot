import { type Client, Events } from '@fluxerjs/core';

/*
 * Reaction menus (confirm.ts, paginate.ts) listen to raw reaction events: the library's collector drops
 * repeat reactions, so pressing the same one twice would only count once.
 */

/** Whether a reaction is `emoji`. Gateway emoji names may drop the variation selector (U+FE0F): compared without it. */
export const sameEmoji = (name: string | null | undefined, emoji: string) => (name ?? '').replace(/️/g, '') === emoji.replace(/️/g, '');

type One = { messageId: string; userId: string; emoji: { name: string | null } };
type Many = { messageId: string; reactions: { userId: string; emoji: { name: string | null } }[] };

/**
 * Call `press(userId, emojiName)` for each reaction added to `messageId` (and removed, with `removals`:
 * paging counts both, so it works without permission to clear the user's reactions). Returns `stop`.
 */
export function onReactions(
  client: Client,
  messageId: string,
  press: (userId: string, emoji: string | null) => void,
  { removals = false } = {},
) {
  const one = (p: One) => {
    if (p.messageId === messageId) press(p.userId, p.emoji.name);
  };
  const many = (p: Many) => {
    if (p.messageId !== messageId) return;
    for (const r of p.reactions) press(r.userId, r.emoji.name);
  };
  client.on(Events.MessageReactionAdd, one);
  client.on(Events.MessageReactionAddMany, many);
  if (removals) client.on(Events.MessageReactionRemove, one);
  return () => {
    client.off(Events.MessageReactionAdd, one);
    client.off(Events.MessageReactionAddMany, many);
    client.off(Events.MessageReactionRemove, one);
  };
}
