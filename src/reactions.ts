import { type Client, Events } from '@fluxerjs/core';

/*
 * Raw reaction events: the library's collector drops repeat reactions, so pressing the same one twice would
 * only count once. Menus (menu.ts) route these events themselves; `onReactions` is `bot.onReactions`.
 */

/** Whether a reaction is `emoji`. Gateway emoji names may drop the variation selector (U+FE0F): compared without it. */
export const sameEmoji = (name: string | null | undefined, emoji: string) => (name ?? '').replace(/️/g, '') === emoji.replace(/️/g, '');

type One = { messageId: string; userId: string; emoji: { name: string | null } };
type Many = { messageId: string; reactions: { userId: string; emoji: { name: string | null } }[] };

/**
 * Call `press(userId, emojiName, removed)` for each reaction added to `messageId` (and removed, with `removals`:
 * paging counts both, so it works without permission to clear the user's reactions). Returns `stop`.
 */
export function onReactions(
  client: Client,
  messageId: string,
  press: (userId: string, emoji: string | null, removed: boolean) => void,
  { removals = false } = {},
) {
  const added = (p: One) => {
    if (p.messageId === messageId) press(p.userId, p.emoji.name, false);
  };
  const removed = (p: One) => {
    if (p.messageId === messageId) press(p.userId, p.emoji.name, true);
  };
  const many = (p: Many) => {
    if (p.messageId !== messageId) return;
    for (const r of p.reactions) press(r.userId, r.emoji.name, false);
  };
  client.on(Events.MessageReactionAdd, added);
  client.on(Events.MessageReactionAddMany, many);
  if (removals) client.on(Events.MessageReactionRemove, removed);
  return () => {
    client.off(Events.MessageReactionAdd, added);
    client.off(Events.MessageReactionAddMany, many);
    client.off(Events.MessageReactionRemove, removed);
  };
}
