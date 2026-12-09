import type { Client, Message } from '@fluxerjs/core';
import type { Caller } from './context.js';
import { onReactions, sameEmoji } from './reactions.js';
import { hasRole } from './roles.js';

/*
 * Reaction-based yes/no prompts: post `text`, add ✅ ❌, and wait for an answer from someone allowed to
 * give it (the command's author, or any bot root).
 */

const YES = '✅';
const NO = '❌';

type AskOptions = {
  client: Client;
  /** Posts the prompt (a reply, a channel message, a DM) and returns it. */
  send: (text: string) => Promise<Message>;
  /** Whose ✅/❌ counts. Other reactions are ignored. */
  mayAnswer: (userId: string) => boolean | Promise<boolean>;
  timeoutMs?: number;
};

/**
 * Post a prompt and wait. `answer`: true on ✅, false on ❌, null on timeout; `by`: who answered.
 * `noReactions`: the reactions couldn't be added (no Add Reactions permission); the prompt is edited to
 * say so and nothing listens, so put another way through in `text`.
 */
export async function ask(text: string, { client, send, mayAnswer, timeoutMs = 120_000 }: AskOptions) {
  const wait = timeoutMs >= 3_600_000 ? `${Math.round(timeoutMs / 3_600_000)}h` : `${Math.round(timeoutMs / 1000)}s`;
  const prompt = await send(`${text}\n\n${YES} to go ahead, ${NO} to cancel (${wait}).`);
  try {
    await prompt.react(YES);
    await prompt.react(NO);
  } catch {
    await prompt.edit({ content: `${text}\n\n(I can't add reactions here, so this can't be answered with ✅/❌.)` }).catch(() => {});
    return { answer: null, by: null, prompt, noReactions: true };
  }

  const result = await new Promise<{ answer: boolean | null; by: string | null }>((resolve) => {
    let settled = false;
    const done = (answer: boolean | null, by: string | null) => {
      if (settled) return;
      settled = true;
      stop();
      clearTimeout(timer);
      resolve({ answer, by });
    };
    const check = async (userId: string, emoji: string | null) => {
      if (userId === client.user?.id) return;
      const yes = sameEmoji(emoji, YES);
      if (!yes && !sameEmoji(emoji, NO)) return;
      if (!(await Promise.resolve(mayAnswer(userId)).catch(() => false))) return;
      done(yes, userId);
    };
    const timer = setTimeout(() => done(null, null), timeoutMs);
    const stop = onReactions(client, prompt.id, (userId, emoji) => void check(userId, emoji));
  });

  await prompt.removeAllReactions().catch(() => {});
  return { ...result, prompt, noReactions: false };
}

/** Anyone holding bot root. */
export const anyRoot = (client: Client) => (userId: string) => hasRole({ id: userId, client }, 'root');

/** Ask whoever ran the command to confirm (a reply). Resolves true on ✅; false on ❌ or after the timeout. */
export async function confirm(caller: Pick<Caller, 'client' | 'reply' | 'user'>, text: string, { timeoutMs = 120_000 } = {}) {
  const { answer, prompt } = await ask(text, {
    client: caller.client,
    send: (t) => caller.reply(t),
    mayAnswer: (userId) => userId === caller.user.id,
    timeoutMs,
  });
  return { ok: answer === true, prompt };
}
