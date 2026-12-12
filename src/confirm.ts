import type { Client, Message } from '@fluxerjs/core';
import type { Caller } from './context.js';
import { Engine } from './menu.js';
import { hasRole } from './roles.js';

/*
 * The core's yes/no prompts, on the menu engine (menu.ts): post `text`, add ✅ ❌, and wait for an answer
 * from someone allowed to give it (the command's author, or any bot root). The caller edits the prompt
 * right after, so an answer only clears the reactions. Prompts end at shutdown.
 */

type AskOptions = {
  client: Client;
  /** Posts the prompt (a reply, a channel message, a DM) and returns it. */
  send: (text: string) => Promise<Message>;
  /** Whose ✅/❌ counts. Other reactions are ignored. */
  mayAnswer: (userId: string) => boolean | Promise<boolean>;
  timeoutMs?: number;
};

/**
 * Post a prompt and wait. `answer`: true on ✅, false on ❌, null on timeout or shutdown; `by`: who
 * answered. `noReactions`: the reactions couldn't be added (no Add Reactions permission); the prompt says
 * so and nothing listens, so put another way through in `text`. `stopped`: the bot is shutting down.
 */
export async function ask(text: string, { client, send, mayAnswer, timeoutMs = 120_000 }: AskOptions) {
  const menu = new Engine({
    client,
    send: (c) => send(c.content ?? ''),
    mayAnswer,
    timeout: timeoutMs,
    botId: client.user?.id,
    quiet: true,
  });
  const yes = await menu.confirm(text);
  if (yes) await menu.end('done'); // answered: stop listening, reactions off (quiet: the text stays)
  const answer = yes ? true : menu.ended === 'cancelled' && menu.answeredBy ? false : null;
  return {
    answer,
    by: answer === null ? null : menu.answeredBy,
    prompt: menu.message!,
    noReactions: menu.ended === 'unusable',
    stopped: menu.ended === 'stopped',
  };
}

/** Anyone holding bot root. */
export const anyRoot = (client: Client) => (userId: string) => hasRole({ id: userId, client }, 'root');

/** Ask whoever ran the command to confirm (a reply). Resolves true on ✅; false on ❌ or after the timeout. */
export async function confirm(caller: Pick<Caller, 'client' | 'reply' | 'user'>, text: string, { timeoutMs = 120_000 } = {}) {
  const menu = new Engine({
    client: caller.client,
    send: (c) => caller.reply(c.content ?? ''), // text only: core prompts have no embeds
    mayAnswer: (userId) => userId === caller.user.id,
    timeout: timeoutMs,
    botId: caller.client.user?.id,
    quiet: true,
  });
  const ok = await menu.confirm(text);
  if (ok) await menu.end('done'); // answered: stop listening, reactions off (quiet: the text stays)
  return { ok, prompt: menu.message! };
}
