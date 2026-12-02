import type { Client, Message, PermissionString } from '@fluxerjs/core';
import type { AuditEntry } from './audit.js';
import type { resolveLimit } from './instance.js';
import type { createLogger, Logger } from './logger.js';
import type { permissionLabel, permissionsIn } from './permissions.js';
import type { canActOn, hasRole, hasStaffFlag } from './roles.js';
import type { SettingDef, SettingType, SettingValue } from './settings.js';
import type { Json, Store } from './store.js';

/*
 * The plugin API. This file is TYPES ONLY: plugins `import type { ... } from 'bitbot'` (erased at
 * runtime) and get every runtime helper through the `bot` object passed to their factory. That way a
 * plugin works wherever its folder is mounted, with no import paths into the core.
 */

export type Command = {
  name: string;
  description: string;
  /** Arguments shown by !help, e.g. "<search> [source]". */
  usage?: string;
  /** Checked before run; also added to the bot's invite link. */
  botPermissions?: PermissionString[];
  /** The caller must have these (Fluxer permissions, in this channel). Implies guildOnly. */
  userPermissions?: PermissionString[];
  /**
   * A bot role (permissions.yaml) the caller must hold: 'root', 'admin', or a role your plugin declares
   * in package.json ("bitbot": { "roles": [...] }). root holds every role. A top-level command needing
   * 'root' or 'admin' is mounted under that group (!admin <name>), so role-gated commands are grouped
   * the same way everywhere. Subcommands inherit it.
   */
  requiredRole?: string;
  /** Refuse to run in DMs. */
  guildOnly?: boolean;
  /**
   * Other names it answers to (`!version` for `!about`), at any depth: a subcommand's alias stands in for
   * its own word (`!admin acc` for `!admin access`). Same rules as `name`; claiming a name or alias another
   * plugin or the core has is a clash, like a name. Shown by !help.
   */
  aliases?: string[];
  /**
   * How often it can be used. Seconds (per user), `{ seconds, per: 'user' | 'guild' | 'bot' }`, or a list
   * of those (all must allow it), e.g. once a day per guild: `{ seconds: 86_400, per: 'guild' }`.
   * 0: no cooldown. Unset: the plugin's default ("bitbot": { "cooldown": ... } in package.json), else the
   * bot's (setting core.cooldown, 5 s). Subcommands inherit it. Bot root and admins are exempt.
   */
  cooldown?: Cooldown;
  /** Child commands, e.g. "admin" -> "status". Children inherit this command's restrictions. */
  subcommands?: Command[];
  /**
   * `args` are the words after the command (and subcommand) name; `rest` is the same text unsplit,
   * spacing kept. `ctx` has the prefix in use and the "this didn't count" calls. Optional for a pure
   * group: running the group shows its subcommands.
   */
  run?: (message: Message, args: string[], rest: string, ctx: CommandContext) => Promise<unknown>;
};

/**
 * Per-run helpers for a command. A use is charged against the command's cooldown when it finishes, unless
 * it threw, or called usage() or refund().
 */
export type CommandContext = {
  /** The prefix in this guild, for hints: `${ctx.prefix}mycommand`. */
  prefix: string;
  /**
   * The input was wrong: reply with the command's standard usage line (its `usage`, with this guild's
   * prefix), plus `note` if given, and don't charge the cooldown. `return ctx.usage()`.
   */
  usage(note?: string): Promise<void>;
  /** This use didn't count (nothing happened, for a reason you've told the user): don't charge the cooldown. */
  refund(): void;
};

export type CooldownLimit = { seconds: number; per: 'user' | 'guild' | 'bot' };
export type Cooldown = number | CooldownLimit | CooldownLimit[];

/**
 * What a plugin's factory returns: its code. Everything about the plugin (id, title, version, settings,
 * roles, default cooldown) is in its package.json, under "bitbot" (see the README), so the bot can list
 * and check plugins without running them.
 */
export type Plugin = {
  commands: Command[];
  /**
   * Runs once, after the bot first connects: register event listeners, start timers.
   * A throw is logged; the plugin stays loaded (its commands work), only what setup didn't get to is
   * missing. Over 30 s, the bot stops waiting for it (it keeps running). A listener you attach to the client that throws is logged under your plugin's
   * name; the other listeners still run.
   */
  setup?: (ctx: PluginContext) => void | Promise<void>;
  /** Runs on shutdown, alongside the other plugins' stops: clear timers, flush state. Given 2 s. */
  stop?: () => void | Promise<void>;
};

/** A plugin's declared settings. Read on use, so chat changes apply immediately. */
export type PluginConfig = {
  /** The setting's value; pass a guild ID for a `perGuild` setting (falls back to the bot-wide value). */
  get<T extends SettingValue = SettingValue>(key: string, guildId?: string): T | undefined;
  /** Required settings that have no value. */
  missing(): string[];
};

/** What setup receives. The same config, store and log are on the factory's `bot` object. */
export type PluginContext = {
  client: Client;
  /** Logger labelled as this plugin (by its path) in the log channel. */
  log: Logger;
  config: PluginConfig;
  /** Key/value storage, private to this plugin; .guild(id) and .user(id) narrow it (see Store). */
  store: Store;
};

export type { AuditEntry, Json, SettingDef, SettingType, SettingValue, Store };

export type { Logger };

/** Core helpers handed to a plugin's factory. One object per plugin: config, store and log are its own. */
export type BotAPI = {
  /**
   * The plugin API version this bot implements: the bot's own "major.minor". Declare what your plugin
   * needs in its package.json, `"bitbot": { "api": "0.3" }`: same major, and at most this minor.
   */
  apiVersion: string;
  /**
   * This plugin's settings, declared in its package.json ("bitbot": { "config": { ... } }). Readable
   * anywhere, the factory included; read on use, since chat changes apply immediately.
   */
  config: PluginConfig;
  /** Key/value storage, private to this plugin; .guild(id) and .user(id) narrow it (see Store). */
  store: Store;
  /** Logger labelled as this plugin in the log channel. */
  log: Logger;
  /**
   * Record an action in the bot's audit log, under this plugin's name: anything an administrator may
   * later ask "who did that?" about (a ban, a role change, a deleted account). Never throws.
   */
  audit: (entry: AuditEntry) => Promise<void>;
  /**
   * The Fluxer library (@fluxerjs/core), the same instance the core uses. Use this for runtime values
   * (EmbedBuilder, Events, parseUserMention, ...) instead of importing the package: a plugin folder
   * mounted outside the bot can't resolve it, and a second copy wouldn't match the core's objects.
   * Types are fine to import directly: `import type { Message } from '@fluxerjs/core'`.
   * Its major version is part of the plugin API: bot API 0.x is fluxer.js 3.x, and moving to a new
   * fluxer.js major is a breaking API change (`!about` shows the version in use).
   */
  fluxer: typeof import('@fluxerjs/core');
  /**
   * The command prefix in a guild (its own, else the bot-wide one), for usage hints:
   * `bot.prefixFor(message.guildId)`. Guilds can each choose their prefix, so don't cache it.
   */
  prefixFor: (guildId?: string | null) => string;
  /** Another logger labelled as a plugin, for a named part of one. Usually `log` is enough. */
  createLogger: (name: string) => ReturnType<typeof createLogger>;
  /** Whether a user holds a bot role (permissions.yaml). root holds every role. */
  hasRole: typeof hasRole;
  /** The bot roles a user holds, sorted (for display). */
  rolesOf: (user: Parameters<typeof hasRole>[0]) => Promise<string[]>;
  /** Immunity: false when `target` outranks `actor` (root > admin > everyone). Check it before acting on a user. */
  canActOn: typeof canActOn;
  hasStaffFlag: typeof hasStaffFlag;
  /** Fluxer UI name for a permission: "CreateExpressions" -> "Create emoji & stickers". */
  permissionLabel: typeof permissionLabel;
  /** A member's effective permissions in a channel. */
  permissionsIn: typeof permissionsIn;
  /** The link that adds the bot to a guild, with the permissions every loaded command needs: `bot.inviteUrl(message.client)`. */
  inviteUrl: (client: Client) => string;
  /**
   * Resolve one of the instance's limits for a guild: `bot.resolveLimit((await client.fetchInstance()).limits,
   * 'emoji_max_size', 512 * 1024, guild.features)`. An instance publishes only what differs from Fluxer's
   * defaults, so pass Fluxer's default for the key as the fallback. fluxer.js fetches the rules; this applies them.
   */
  resolveLimit: typeof resolveLimit;
};

/**
 * What a plugin's index.ts default-exports:
 *   import type { PluginFactory } from 'bitbot';
 *   const plugin: PluginFactory = (bot) => ({ commands: [...] });
 *   export default plugin;
 */
export type PluginFactory = (bot: BotAPI) => Plugin | Promise<Plugin>;
