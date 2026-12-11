import { randomBytes } from 'node:crypto';
import { EmbedBuilder, serializeError, type Client, type PermissionString } from '@fluxerjs/core';
import { coreSettings } from './core-settings.js';
import { permissionLabel, permissionsIn } from './permissions.js';
import { clip, oneLine } from './text.js';

/*
 * Logging. Every line goes to the console; notices, warnings and errors also go to the log channel when
 * one is set (setting core.log_channel, or BITBOT_LOG_CHANNEL). Those written while starting (before the
 * first Ready) are posted together, as one message, once connected.
 * Use notice for normal events an operator should see (e.g. an account was disabled), not for problems.
 * Debug mode (BITBOT_DEBUG=true, or !root debug on) shows debug lines and puts error details in user replies.
 */

type Level = 'debug' | 'info' | 'notice' | 'warn' | 'error';
type Fields = Record<string, unknown>;

/** Runtime override from !root debug when the debug setting can't be stored (BITBOT_DEBUG is set in env). */
let debugOverride: boolean | null = null;
let client: Client | null = null;
const logChannelId = () => coreSettings.logChannel();

export const isDebug = () => debugOverride ?? coreSettings.debug();
/** Override debug mode until restart (null: back to the setting). */
export function setDebug(on: boolean | null) {
  debugOverride = on;
}

/** Start posting warnings and errors to the log channel (if configured). Call once the client exists. */
export function attachLogChannel(c: Client) {
  client = c; // whether to post is decided per line, so a log_channel change applies at once
}

/**
 * Verify the log channel is usable: it exists, the bot can see it, and can post there.
 * Runs on every (re)connect; problems go to the console only (the channel is what's broken).
 */
export async function checkLogChannel(c: Client) {
  const channelId = logChannelId();
  if (!channelId) return;
  const problem = await (async () => {
    const channel = await c.channels.resolve(channelId).catch(() => null);
    if (!channel) return "it doesn't exist or the bot can't see it";
    const guildId = (channel as { guildId?: string | null }).guildId;
    const guild = guildId ? c.guilds.get(guildId) : null;
    if (!guild) return "it isn't a channel in a server the bot is in";
    const me = guild.members.me ?? (await guild.members.fetchMe());
    const perms = permissionsIn(me, guild, channelId);
    const needed: PermissionString[] = ['ViewChannel', 'SendMessages', 'EmbedLinks'];
    const missing = needed.filter((p) => !perms.has(p));
    return missing.length ? `the bot is missing ${missing.map(permissionLabel).join(', ')} there` : null;
  })().catch((error) => `checking it failed: ${errorMessage(error)}`);

  if (problem) console.warn(`Log channel ${channelId} can't be used: ${problem}. Errors will only be logged here.`);
}

/** Short message for an unknown thrown value. */
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Who wrote a log line: a part of the core ("core", "repos", ...) or a plugin (its path, "gh-bitrotcafe-bitbotplugins/whoami"). */
export type Source = { kind: 'module' | 'plugin'; name: string };

type Entry = { level: Level; source: Source; message: string; fields?: Fields; error?: unknown; ref?: string };

const STYLE: Record<Exclude<Level, 'debug' | 'info'>, { emoji: string; color: number }> = {
  notice: { emoji: '🔵', color: 0x3b82f6 },
  warn: { emoji: '🟡', color: 0xeab308 },
  error: { emoji: '🔴', color: 0xef4444 },
};

/** Fit text into an embed field: trimmed, wrapped in a code block. */
const block = (text: string, lang = '') => `\`\`\`${lang}\n${clip(text, 990)}\n\`\`\``;

/** The log-channel post for an entry: an embed with a color bar per level. */
function toEmbed({ level, source, message, fields, error, ref }: Entry) {
  const style = STYLE[level as keyof typeof STYLE];
  const embed = new EmbedBuilder()
    .setTitle(`${style.emoji} ${level.toUpperCase()}`)
    .setColor(style.color)
    .setDescription(message.slice(0, 2000))
    .setTimestamp()
    .addFields({ name: source.kind === 'plugin' ? 'Plugin' : 'Module', value: `\`${source.name}\``, inline: true });
  if (ref) embed.addFields({ name: 'Ref', value: `\`${ref}\``, inline: true });
  if (error !== undefined) {
    const text = error instanceof Error ? error.message : String(error);
    embed.addFields({ name: 'Error', value: block(text) });
    if (isDebug() && error instanceof Error && error.stack) {
      embed.addFields({ name: 'Stack', value: block(error.stack.split('\n').slice(1, 8).join('\n')) });
    }
  }
  if (fields && Object.keys(fields).length) embed.addFields({ name: 'Details', value: block(JSON.stringify(fields, null, 2), 'json') });
  return embed;
}

/*
 * Log channel flood guard: at most POST_LIMIT posts per POST_WINDOW_MS. Past that, lines go to the console
 * only, and one summary of how many were held back is posted when the window ends. A plugin failing every
 * second would otherwise bury the channel (and hit the API's rate limits).
 */
const POST_LIMIT = 10;
const POST_WINDOW_MS = 60_000;
let windowStart = 0;
let posted = 0;
let suppressed = 0;

function post(channelId: string, embed: EmbedBuilder) {
  client!.channels
    .send(channelId, { embeds: [embed] })
    .catch((postError) => console.error('Could not post to the log channel:', postError)); // console only: no loop
}

function postToLogChannel(channelId: string, entry: Entry) {
  const now = Date.now();
  if (now - windowStart >= POST_WINDOW_MS) {
    windowStart = now;
    posted = 0;
  }
  if (posted >= POST_LIMIT) {
    if (suppressed++ === 0) {
      setTimeout(
        () => {
          const embed = new EmbedBuilder()
            .setTitle(`${STYLE.warn.emoji} WARN`)
            .setColor(STYLE.warn.color)
            .setDescription(`${suppressed} more log line(s) weren't posted here (over ${POST_LIMIT} a minute). See the console log.`)
            .setTimestamp();
          suppressed = 0;
          const id = logChannelId();
          if (client?.user && id) post(id, embed);
        },
        windowStart + POST_WINDOW_MS - now,
      ).unref();
    }
    return;
  }
  posted++;
  post(channelId, toEmbed(entry));
}

function emit(entry: Entry) {
  const { level, source, message, fields, error, ref } = entry;
  if (level === 'debug' && !isDebug()) return;
  const extra = { ...fields, ...(error === undefined ? {} : { error: serializeError(error) }) };
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(6)} [${source.name}] ${message}${ref ? ` (ref ${ref})` : ''}`;
  const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  Object.keys(extra).length ? out(line, extra) : out(line);

  if (level !== 'notice' && level !== 'warn' && level !== 'error') return;
  // Before the first Ready the API rejects us: held, and posted as one message by postStartupLog.
  if (early) {
    if (early.length < EARLY_MAX) early.push(entry);
    else earlyDropped++;
    return;
  }
  const channelId = client?.user ? logChannelId() : '';
  if (channelId) postToLogChannel(channelId, entry);
}

/* Notices, warnings and errors written before the first Ready (null once they're posted). */
const EARLY_MAX = 200;
let early: Entry[] | null = [];
let earlyDropped = 0;
const RANK = { notice: 0, warn: 1, error: 2 } as const;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Post what was logged during startup to the log channel, as one message (one line per entry, worst level
 * first in the title and color). Call once connected; later lines are posted as they come.
 */
export function postStartupLog() {
  const entries = early ?? [];
  const dropped = earlyDropped;
  early = null;
  const channelId = client?.user ? logChannelId() : '';
  if (!channelId || !entries.length) return;
  const levels = entries.map((e) => e.level as keyof typeof RANK);
  const worst = levels.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  const count = (level: keyof typeof RANK, word: string) => {
    const n = levels.filter((l) => l === level).length;
    return n ? plural(n, word) : '';
  };
  const counts = [count('error', 'error'), count('warn', 'warning'), count('notice', 'notice')].filter(Boolean).join(', ');
  const lines = entries.map(({ level, source, message, error, ref }) => {
    const why = error === undefined ? '' : `: ${errorMessage(error)}`;
    return clip(
      oneLine(`${STYLE[level as keyof typeof STYLE].emoji} \`${source.name}\` ${message}${why}${ref ? ` (ref ${ref})` : ''}`),
      400,
    );
  });
  const shown: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > 3900) break;
    shown.push(line);
    length += line.length + 1;
  }
  const more = lines.length - shown.length + dropped;
  if (more) shown.push(`…and ${more} more, see the console`);
  const embed = new EmbedBuilder()
    .setTitle(`${STYLE[worst].emoji} Startup: ${counts}`)
    .setColor(STYLE[worst].color)
    .setDescription(shown.join('\n'))
    .setTimestamp();
  posted++; // counts toward the flood guard like any post
  post(channelId, embed);
}

/** A logger labelled with where its lines come from. Plugins get theirs with kind "plugin". */
export function createLogger(name: string, kind: Source['kind'] = 'module') {
  const source: Source = { kind, name };
  return {
    debug: (message: string, fields?: Fields) => emit({ level: 'debug', source, message, fields }),
    info: (message: string, fields?: Fields) => emit({ level: 'info', source, message, fields }),
    /** Like info, but also posted to the log channel. */
    notice: (message: string, fields?: Fields) => emit({ level: 'notice', source, message, fields }),
    warn: (message: string, fields?: Fields) => emit({ level: 'warn', source, message, fields }),
    /** Logs the error and returns a short reference ID to show users, so they can be matched up. */
    error: (message: string, error?: unknown, fields?: Fields): string => {
      const ref = randomBytes(3).toString('hex');
      emit({ level: 'error', source, message, fields, error, ref });
      return ref;
    },
  };
}

export type Logger = ReturnType<typeof createLogger>;
