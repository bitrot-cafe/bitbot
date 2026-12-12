import { EmbedBuilder, parsePrefixCommand, type Message } from '@fluxerjs/core';
import { coreSettings } from './core-settings.js';
import { humanDuration, takeCooldown, type Reservation } from './cooldown.js';
import { confirm } from './confirm.js';
import { createContext } from './context.js';
import { coreSignal, PluginStoppedError, runAs, runSignal } from './guard.js';
import { groupUsage, usageLine } from './help.js';
import { createLogger, errorMessage, isDebug } from './logger.js';
import { menusFor } from './menu.js';
import { checkAccess, permissionErrorReply } from './permissions.js';
import { applyFixes, parseOptions, resolveOptions } from './options.js';
import { type BotCommand, resolveCommand } from './registry.js';
import { rolesOf } from './roles.js';
import { clip, code } from './text.js';

/*
 * Commands: from a message to a reply. Every command takes this path: prefix (or mention), lookup,
 * access, cooldown, run, and the error reply.
 */

const log = createLogger('core');

/** How long a refusal (no access) isn't repeated to the same user for the same command and reason. */
export const REFUSAL_WINDOW_MS = 60_000;
const refused = new Map<string, number>();
let lastSweep = 0;

/** Whether to tell `key` now: once per window, like a cooldown's "wait" reply. */
function tellOnce(key: string, now = Date.now()) {
  if (now - lastSweep > REFUSAL_WINDOW_MS) {
    lastSweep = now;
    for (const [k, until] of refused) if (until <= now) refused.delete(k);
  }
  if ((refused.get(key) ?? 0) > now) return false;
  refused.set(key, now + REFUSAL_WINDOW_MS);
  return true;
}
/** For tests. */
export const resetRefusals = () => refused.clear();

/** How long the "did you mean" question about phone punctuation waits (tests shorten it). */
export const punctuationPrompt = { timeoutMs: 60_000 };

/** The reply when a command's plugin was stopped before or while it ran. */
const stoppedReply = (command: BotCommand) => `\`${command.origin}\` isn't running anymore (it was stopped).`;
const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError';

/**
 * Handle a message: run the command it calls, if any. `me` is the bot's user ID (for a mention used as
 * the prefix). Never throws: a failing command is logged and answered with a ref.
 */
export async function handleMessage(message: Message, me: string | undefined) {
  if (message.author.bot || !message.content) return;

  // The guild's prefix, or a mention of the bot (always works, so an odd prefix can't lock anyone out).
  const start = message.content.trimStart();
  const prefix = coreSettings.prefix(message.guildId); // shown in replies
  const used = (me && [`<@${me}>`, `<@!${me}>`].find((m) => start.startsWith(m))) || prefix;
  const parsed = parsePrefixCommand(message.content, used);
  if (!parsed) return;

  const resolved = resolveCommand(parsed.command, parsed.args);
  if (!resolved) return;
  const { command, args, depth, typed } = resolved;
  // The text after the command path, spacing kept: drop the prefix, then one word per path level.
  let rest = start.trimEnd().slice(used.length).trimStart(); // trimmed like parsePrefixCommand
  for (let i = 0; i < depth; i++) rest = rest.replace(/^\S+\s*/, '');

  let counted = true;
  // The run's own signal and menus: when it ends, the signal is let go and a menu still open is ended.
  const signal = runSignal(command.load?.signal ?? coreSignal());
  const menus = menusFor(
    { client: message.client, userId: message.author.id, reply: (content) => message.reply(content), prefix, botId: me },
    command.load,
  );
  const ctx = createContext(message, {
    ...menus.api,
    args,
    rest,
    prefix,
    invokedAs: typed.join(' '),
    signal: signal.signal,
    refund: () => void (counted = false),
    usage: async (note) => {
      counted = false;
      await message.reply(`Usage: \`${usageLine(command, prefix)}\`${note ? `\n${note}` : ''}`);
    },
  });

  try {
    try {
      const problem = await checkAccess(ctx, command);
      if (problem) {
        // Told once a minute: asking again (or a script asking) doesn't get a reply each time.
        if (tellOnce(`${message.author.id}:${command.name}:${problem}`)) await message.reply(problem);
        return;
      }
      if (!command.run) return void (await message.reply(groupUsage(command, prefix))); // a group on its own: show what's in it
      // Bot root and admins are exempt; otherwise the command's own cooldown, else the plugin's, else the bot's.
      // The window is reserved now and charged only if the use counted (see cooldown.ts).
      const held = await rolesOf(message.author);
      let reservation: Reservation = { commit() {}, release() {} };
      if (!held.has('root') && !held.has('admin')) {
        const cooldown = takeCooldown(
          { userId: message.author.id, guildId: message.guildId },
          command,
          command.cooldown ?? coreSettings.cooldown(message.guildId),
        );
        if (!cooldown.ok) {
          const whose = cooldown.per === 'user' ? '' : cooldown.per === 'guild' ? ' (shared by this server)' : ' (shared by everyone)';
          if (cooldown.warn)
            await message.reply(`⏳ \`${prefix}${command.name}\` can be used again in ${humanDuration(cooldown.seconds)}${whose}.`);
          return;
        }
        reservation = cooldown;
      }
      // Typed options, read while the cooldown window is held: a user on cooldown was refused above, before
      // any parsing, question or lookup, and one question per user and command can be open. Wrong input
      // (one line and the usage line), ❌ and a timeout release the window: only a run is charged.
      const readOptions = async (options: NonNullable<typeof command.options>) => {
        const wrong = (error: string) => message.reply(`${error}\nUsage: \`${usageLine(command, prefix)}\``);
        const parsed = parseOptions(options, rest);
        if (!parsed.ok) {
          await wrong(parsed.error);
          return false;
        }
        if (parsed.fixes.length) {
          // Phone punctuation (—dry, “quotes”): setting core.punctuation decides.
          const mode = coreSettings.punctuation(message.guildId);
          const corrected = `${prefix}${ctx.invokedAs} ${applyFixes(rest, parsed.fixes)}`;
          if (mode === 'refuse') {
            const hints = [
              parsed.fixes.some((f) => f.kind === 'dash') ? 'two hyphens for an option (`--name`)' : '',
              parsed.fixes.some((f) => f.kind === 'quote') ? 'straight quotes (`"`)' : '',
            ].filter(Boolean);
            await message.reply(`Use ${hints.join(' and ')}: ${code(corrected, 300)}`);
            return false;
          }
          if (mode === 'ask' && !(await confirm(ctx, `Did you mean ${code(corrected, 300)}?`, punctuationPrompt)).ok) return false;
        }
        const resolved = await resolveOptions(options, parsed.raw, ctx);
        if (!resolved.ok) {
          await wrong(resolved.error);
          return false;
        }
        ctx.options = resolved.values;
        return true;
      };
      if (command.options?.length) {
        let ready = false;
        try {
          ready = await readOptions(command.options);
        } finally {
          if (!ready) reservation.release();
        }
        if (!ready) return;
      }
      // Its plugin was stopped while this waited (a question above): not run.
      const load = command.load;
      if (load?.stopping) {
        reservation.release();
        return void (await message.reply(stoppedReply(command)));
      }
      try {
        const run = command.run;
        // A plugin's command runs as that plugin's load (guard.ts): what it starts is attributed to it, and a
        // stop waits for it to finish.
        if (load) await load.run(() => runAs(load, () => run(ctx)));
        else await run(ctx);
      } catch (error) {
        reservation.release();
        throw error;
      }
      if (counted) reservation.commit();
      else reservation.release();
    } catch (error) {
      // Cut off by a stop (forced, out of time, or shutdown): not a bug in the command.
      if (command.load?.signal.aborted && (error instanceof PluginStoppedError || isAbort(error))) {
        log.info(`Command "${command.name}" was cut off: its plugin ${command.origin} was stopped`);
        return void (await message.reply(stoppedReply(command)).catch(() => {}));
      }
      const context = { user: message.author.id, guild: message.guildId, channel: message.channelId, content: clip(message.content, 300) };
      // The API refused for lack of a permission (often: the bot can't post in this channel). That's a
      // guild's configuration, not a bug: logged at info, so it reaches the console but not the log channel
      // (whose flood guard would otherwise spend its budget on these and drop real errors).
      const denied = permissionErrorReply(error);
      if (denied) {
        log.info(`Command "${command.name}" was refused a permission by the API`, { ...context, error: errorMessage(error) });
        return void (await message.reply(denied).catch(() => {}));
      }
      const ref = log.error(`Command "${command.name}" failed`, error, context);
      const embed = new EmbedBuilder()
        .setTitle('❌ Something went wrong')
        .setColor(0xef4444)
        .setDescription(`\`${prefix}${command.name}\` failed. A bot admin can look it up with the ref below.`)
        .addFields({ name: 'Ref', value: `\`${ref}\``, inline: true });
      if (isDebug()) embed.addFields({ name: 'Error (debug mode)', value: `\`\`\`\n${errorMessage(error).slice(0, 990)}\n\`\`\`` });
      // No Embed links here? Fall back to text. Can't even reply? It's logged; nothing more to do.
      await message
        .reply({ embeds: [embed] })
        .catch(() => message.reply(`❌ \`${prefix}${command.name}\` failed (ref ${ref}).`))
        .catch(() => {});
    }
  } finally {
    signal.detach();
    menus.close();
  }
}
