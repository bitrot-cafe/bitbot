import { readEnv } from './config.js';
import { defineSettings, getSetting } from './settings.js';

/*
 * The core's own settings (scope "core"). Most have an environment variable (BITBOT_LOG_CHANNEL, ...): set,
 * it pins the value over what's stored in the database, which is how a deployment fixes a setting (see
 * settings.ts). A bad env value is fatal at startup (index.ts checks coreSettingProblems); until then it's
 * ignored, so logging can never throw.
 */
const PREFIX_PATTERN = '\\S{1,8}';
// BITBOT_PREFIX in the environment is the prefix setting's default. A bad one is reported (fatal, like every
// other bad environment value) in its own words, and '!' is declared instead so it's reported once.
const envPrefix = readEnv('BITBOT_PREFIX');
const badPrefix = envPrefix !== undefined && !new RegExp(`^(?:${PREFIX_PATTERN})$`, 'u').test(envPrefix);

export const coreSettingProblems = defineSettings('core', {
  prefix: {
    type: 'string',
    description: 'Command prefix (per guild: coming). Mentioning the bot always works too.',
    // BITBOT_PREFIX in the environment is the default rather than a pin, so guilds can still choose their own.
    default: badPrefix ? '!' : (envPrefix ?? '!'),
    env: false,
    perGuild: true,
    pattern: PREFIX_PATTERN,
  },
  cooldown: {
    type: 'number',
    description: 'Default seconds between uses of a command, per user, for commands that set none. 0: off. Bot root and admins are exempt.',
    default: 5,
    perGuild: true,
  },
  punctuation: {
    type: 'string',
    description:
      'Phone punctuation in commands (—dry for --dry, curly quotes): ask (offer the corrected command), fix (run it corrected) or refuse.',
    default: 'ask',
    env: false,
    perGuild: true,
    pattern: 'ask|fix|refuse',
  },
  plugins_list: {
    type: 'string',
    description: 'How admin plugins lists plugins: full (one line each) or brief (the available ones on one line).',
    default: 'full',
    env: false,
    pattern: 'full|brief',
  },
  status: {
    type: 'string',
    description: 'Bot status text. Placeholders: {prefix}, {guilds}.',
    default: '{prefix}help | Live in {guilds} guilds',
  },
  log_channel: {
    type: 'id',
    description: 'Channel that receives notices, warnings and errors. Use a private channel.',
  },
  debug: {
    type: 'boolean',
    description: 'Debug mode: debug logs, error details in replies, "DEBUG: commit" status, plugin guardrails off.',
    default: false,
    rootOnly: true, // also turns plugin guardrails off
  },
  help_page_path: {
    type: 'string',
    description: 'Where to write the static HTML command list, e.g. public/help.html. Empty: none.',
    rootOnly: true, // a path on the host: a typo could overwrite another file
  },
  help_url: {
    type: 'url',
    description: 'Public URL of that page; !help links to it.',
  },
});

if (badPrefix) coreSettingProblems.push(`BITBOT_PREFIX: "${envPrefix}" isn't a valid prefix (1 to 8 characters, no spaces)`);

export const coreSettings = {
  /** The prefix in a guild (its own, else the bot-wide one); bot-wide for DMs. */
  prefix: (guildId?: string | null) => getSetting<string>('core', 'prefix', guildId ?? '') ?? '!',
  /** Default cooldown (seconds) for commands that set none. */
  cooldown: (guildId?: string | null) => Math.max(0, getSetting<number>('core', 'cooldown', guildId ?? '') ?? 5),
  /** What to do with phone punctuation in a command's options (options.ts). */
  punctuation: (guildId?: string | null) => (getSetting<string>('core', 'punctuation', guildId ?? '') ?? 'ask') as 'ask' | 'fix' | 'refuse',
  /** How `admin plugins` shows the available plugins (operate.ts). */
  pluginsList: () => (getSetting<string>('core', 'plugins_list') ?? 'full') as 'full' | 'brief',
  status: () => getSetting<string>('core', 'status') ?? '',
  logChannel: () => getSetting<string>('core', 'log_channel') ?? '',
  debug: () => getSetting<boolean>('core', 'debug') ?? false,
  helpPagePath: () => getSetting<string>('core', 'help_page_path') ?? '',
  helpUrl: () => getSetting<string>('core', 'help_url') ?? '',
};
