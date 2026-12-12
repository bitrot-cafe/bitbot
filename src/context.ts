import type { Guild, GuildMember, Message } from '@fluxerjs/core';
import type { CommandContext } from './plugin.js';

/*
 * The context a command runs with (CommandContext in plugin.ts). Built from the invoking message today;
 * nothing a command uses depends on that, except `message` itself, which is why it's nullable.
 */

/** What the dispatcher works out for a run; the rest comes from the message. */
export type RunParts = Pick<
  CommandContext,
  'args' | 'rest' | 'prefix' | 'invokedAs' | 'signal' | 'usage' | 'refund' | 'menu' | 'confirm' | 'choose' | 'ask' | 'paginate'
> &
  Partial<Pick<CommandContext, 'options'>>;

/** Who's asking and where: what access checks, confirm prompts and paging need from a context. */
export type Caller = Pick<CommandContext, 'user' | 'guildId' | 'channelId' | 'client' | 'guild' | 'member' | 'reply'>;

/** The parts of a context that come from the message. Lookups are made once, on first use. */
export function callerFrom(message: Message): Omit<CommandContext, keyof RunParts> {
  let guild: Promise<Guild | null> | undefined;
  let member: Promise<GuildMember | null> | undefined;
  const resolveGuild = () => (guild ??= message.guildId ? message.resolveGuild() : Promise.resolve(null));
  return {
    user: message.author,
    guildId: message.guildId,
    isDM: message.guildId === null,
    channelId: message.channelId,
    client: message.client,
    guild: resolveGuild,
    member: () => (member ??= resolveGuild().then((g) => (g ? g.members.resolve(message.author.id) : null))),
    attachments: [...message.attachments.values()],
    reply: (content) => message.reply(content),
    dm: (content) => message.author.send(content),
    react: (emoji) => message.react(emoji),
    typing: async () => {
      const channel = message.channel ?? (await message.resolveChannel());
      await (channel as { sendTyping?: () => Promise<void> }).sendTyping?.();
    },
    message,
  };
}

/** A command's context for `message`. */
export const createContext = (message: Message, parts: RunParts): CommandContext => ({ ...callerFrom(message), options: {}, ...parts });
