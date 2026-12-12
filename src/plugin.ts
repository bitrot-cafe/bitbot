import type {
  Client,
  Guild,
  GuildChannel,
  GuildMember,
  Message,
  MessageAttachment,
  MessageSendOptions,
  PermissionString,
  Role,
  User,
} from '@fluxerjs/core';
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
  /** Arguments shown by !help, e.g. "<search> [source]". Generated from `options` when unset. */
  usage?: string;
  /**
   * Typed arguments, parsed and checked before `run` (see CommandOption): `ctx.options.<name>`. Wrong input
   * gets a one-line reply with the usage line and isn't charged to the cooldown. Declare the command with
   * `bot.command({...})` for typed `ctx.options`. A command with options can't have subcommands.
   */
  options?: readonly CommandOption[];
  /** Checked before run; also added to the bot's invite link. */
  botPermissions?: PermissionString[];
  /** The caller must have these (Fluxer permissions, in this channel). Implies guildOnly. */
  userPermissions?: PermissionString[];
  /**
   * A bot role (permissions.yaml) the caller must hold: 'root', 'admin', or a role your plugin declares
   * in package.json ("bitbot": { "roles": [...] }). root holds every role. A top-level command needing
   * 'root' or 'admin' is mounted under that group (!admin <name>), so role-gated commands are grouped
   * the same way everywhere. Subcommands inherit it, and may add a stricter one of their own: a
   * subcommand with 'root' under an 'admin' command needs both (root holds both).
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
   * What the command does. `ctx` has what was typed, who ran it and where, and how to answer (see
   * CommandContext). Optional for a pure group: running the group shows its subcommands.
   */
  run?: (ctx: CommandContext) => Promise<unknown>;
};

/**
 * One run of a command: what was typed, who ran it and where, and how to answer. A use is charged against
 * the command's cooldown when it finishes, unless it threw, or called usage() or refund().
 *
 * Its own fields and functions are the bot's API; the objects it hands out (User, Guild, Message, ...)
 * are fluxer.js's, covered by the plugin's declared fluxer.js range. Fields may be added; none will be
 * renamed or removed within a major.
 */
export type CommandContext = {
  /** The words after the command (and subcommand) name. */
  args: string[];
  /** The same text unsplit, spacing kept. */
  rest: string;
  /** The command's typed `options`, parsed and checked (`{}` for a command without any). */
  options: Record<string, unknown>;
  /** The prefix in this guild, for hints: `${ctx.prefix}mycommand`. */
  prefix: string;
  /** The command path as typed (lower case): an alias where one was used, e.g. "admin acc sync". */
  invokedAs: string;
  /** Who ran it. */
  user: User;
  /** The guild it was run in; null in DMs. */
  guildId: string | null;
  /** `guildId === null`. */
  isDM: boolean;
  channelId: string;
  client: Client;
  /** The guild, resolved once per run (cache, then API); null in DMs. */
  guild(): Promise<Guild | null>;
  /** The caller as a member of the guild, resolved once per run; null in DMs. */
  member(): Promise<GuildMember | null>;
  /** Files attached to the invoking message (empty if none). */
  attachments: MessageAttachment[];
  /**
   * Reply to the caller here. Returns the message sent (to edit it or add reactions, e.g. for a menu).
   * Rejects like the fluxer.js call it wraps (e.g. no permission to post here).
   */
  reply(content: string | MessageSendOptions): Promise<Message>;
  /** Send the caller a direct message. Rejects if they don't accept DMs from the bot: catch it and say so. */
  dm(content: string | MessageSendOptions): Promise<Message>;
  /** React to the invoking message (does nothing if there is none). */
  react(emoji: string): Promise<void>;
  /** Show "typing…" in the channel, for a command that takes a while. */
  typing(): Promise<void>;
  /**
   * "Out of time, drop it": aborted when the plugin is stopped and its time is up (see `bot.signal`). A
   * running command is waited for on a normal stop, so it can finish. It belongs to this run: once the
   * command returns, it never fires (so a listener on it needn't be removed). Work meant to outlive the
   * command uses `bot.signal`.
   */
  signal: AbortSignal;
  /**
   * A menu for the caller: one message going through steps, answered with reactions (see Menu). Nothing is
   * posted until its first step. A menu still open when the command returns is ended. Commands that open
   * menus should list `AddReactions` in `botPermissions`.
   */
  menu(options?: MenuOptions): Menu;
  /** A one-step menu: ✅ / ❌. True on ✅; false on ❌, a timeout or a stop. */
  confirm(content: MenuContent, options?: MenuOptions): Promise<boolean>;
  /** A one-step menu: pick one of `items` from a numbered list. The item, or null. */
  choose<T>(items: readonly T[], options: ChooseOptions<T> & MenuOptions): Promise<T | null>;
  /** A one-step menu: the caller replies to it with text. The trimmed text, or null. */
  ask(content: MenuContent, options?: MenuAskOptions & MenuOptions): Promise<string | null>;
  /**
   * Post `pages` and let the caller turn them with ⬅️ ➡️ until the idle timeout. Resolves with the message
   * once posted; paging carries on in the background (the command doesn't wait for it).
   */
  paginate(pages: PageSource, options?: MenuOptions & { start?: number }): Promise<Message | null>;
  /**
   * The input was wrong: reply with the command's standard usage line (its `usage`, with this guild's
   * prefix), plus `note` if given, and don't charge the cooldown. `return ctx.usage()`.
   */
  usage(note?: string): Promise<void>;
  /** This use didn't count (nothing happened, for a reason you've told the user): don't charge the cooldown. */
  refund(): void;
  /**
   * The message that invoked the command: for what the context doesn't cover. Null when a command is run
   * some other way, so check it.
   */
  message: Message | null;
};

/**
 * One typed argument. Given in declared order, or by name anywhere before a `rest` value: `--amount 5`.
 * A named `bool` is a switch (`--dry` is true, and takes no value). Double quotes group words: `"two words"`.
 * A `channel` can be any channel in the guild: check its type and the caller's permissions.
 *
 * | type      | accepts                                                    | gives        |
 * | `string`  | a word or "quoted text"                                    | string       |
 * | `int`     | a whole number                                             | number       |
 * | `number`  | a number (`1.5`, `-3`)                                     | number       |
 * | `bool`    | yes/no, on/off, true/false, 1/0                            | boolean      |
 * | `user`    | a mention or ID                                            | User         |
 * | `member`  | a mention or ID, in this guild (guild only)                | GuildMember  |
 * | `channel` | `#channel`, an ID, or its exact name, in this guild (guild only) | GuildChannel |
 * | `role`    | `@role`, an ID, or its name (any case), in this guild (guild only) | Role   |
 */
export type CommandOption = {
  /** Lower case letters, digits, "-" and "_"; unique within the command. */
  name: string;
  type: OptionType;
  /** Shown by `!help <command>`. */
  description?: string;
  /** Default true, unless `default` is set. Required options come before optional ones. */
  required?: boolean;
  /** The value when it's not given (string, int, number and bool only). */
  default?: string | number | boolean;
  /** The only values accepted (string: any case; the declared spelling is passed on). */
  choices?: readonly (string | number)[];
  /** int/number: the smallest and largest value; string: the shortest and longest. */
  min?: number;
  max?: number;
  /** The last option, a string: the rest of the text, as typed (spacing and quotes kept; no `--x` in it). */
  rest?: boolean;
};

/** What a menu shows: text, or message options (only `content` and `embeds` are used). */
export type MenuContent = string | MessageSendOptions;

export type MenuOptions = {
  /** How long the menu waits between answers, in ms. Default 2 minutes, at most 15. */
  timeout?: number;
};

/** Why a menu is over. `unusable`: the bot can't add reactions there. */
export type MenuEnd = 'done' | 'cancelled' | 'timeout' | 'stopped' | 'unusable';

/** A reaction button: its emoji, a word for the hint line ("✂️ split"), and what picking it gives. */
export type MenuButton<V> = { emoji: string; label: string; value: V };

/** How `choose` shows its list: `render` (a line per item, in the bot's embed) or `page` (your own look). */
export type ChooseOptions<T> = ChooseCommon &
  (
    | {
        /** One line for an item (shown after its number), in the bot's list embed. */
        render: (item: T, index: number) => string;
        page?: never;
      }
    | {
        /**
         * Your own look for a page (one embed per item, thumbnails): each shown item comes with the number
         * reaction that picks it. `page` and `pages` for a footer ("page 2/4").
         */
        page: (entries: { item: T; index: number; emoji: string }[], page: number, pages: number) => MenuContent;
        render?: never;
      }
  );

type ChooseCommon = {
  /** The list's title (with `render`). */
  title?: string;
  /** Items per page, 1–10 (default 5): each is a reaction the bot adds, so fewer is quicker. */
  pageSize?: number;
  /** The page to start on (0-based). */
  start?: number;
};

export type MenuAskOptions = {
  /** Check a reply: return a problem to show (the menu asks again), or undefined to accept it. */
  validate?: (text: string) => string | undefined | Promise<string | undefined>;
};

/** Pages for `paginate`: a list, or a count and a function giving each page when it's shown. */
export type PageSource = readonly MenuContent[] | { count: number; render: (page: number) => MenuContent };

/**
 * A menu: one message, answered by whoever ran the command, with reactions. Each step edits the message,
 * shows its reactions and a hint line ("✅ to go ahead, ❌ to cancel (2m)"), and waits. ❌ cancels at
 * every step; nothing for the idle timeout (2 min) ends it; so does the plugin stopping. Once it has ended,
 * the message says why, and every step returns its empty value (null, false) at once without posting:
 * `if (x === null) return` is always right. Ordinary chat messages are never read: `ask` takes a reply to
 * the menu's message. One step at a time: starting one while another waits throws.
 *
 *   const menu = ctx.menu();
 *   const emote = await menu.choose(results, { title: 'Results', render: (e) => e.name });
 *   if (emote === null) return;
 *   const how = await menu.buttons(preview(emote), [
 *     { emoji: '✅', label: 'add', value: 'add' },
 *     { emoji: '✏️', label: 'rename', value: 'rename' },
 *   ]);
 *   ...
 *   await menu.done(`Added ${emote.name}.`);
 */
export type Menu = {
  /** The menu's message, once its first step has posted it. */
  readonly message: Message | null;
  /** Why it's over; null while it's open. Tells "no" from "nobody answered". */
  readonly ended: MenuEnd | null;
  /** ✅ / ❌: true on ✅; false otherwise. */
  confirm(content: MenuContent): Promise<boolean>;
  /** One reaction per button, plus ❌: the picked button's value, or null. */
  buttons<V>(content: MenuContent, buttons: readonly MenuButton<V>[]): Promise<V | null>;
  /** A numbered list (an embed), paged with ⬅️ ➡️: the picked item, or null. */
  choose<T>(items: readonly T[], options: ChooseOptions<T>): Promise<T | null>;
  /**
   * Text: the caller replies to the menu's message ("Reply to this message to answer" is added). A reply
   * starting with the prefix is a command, not an answer. The trimmed text, or null.
   */
  ask(content: MenuContent, options?: MenuAskOptions): Promise<string | null>;
  /**
   * Between steps, while work is done ("Preparing…"): show `content`, take the reactions off. The idle
   * timeout waits for the next step.
   */
  status(content: MenuContent): Promise<void>;
  /** End the menu: show `content` (or keep what's shown), reactions cleared. */
  done(content?: MenuContent): Promise<void>;
};

export type OptionType = 'string' | 'int' | 'number' | 'bool' | 'user' | 'member' | 'channel' | 'role';

/** What each option type gives. */
export type OptionValues = {
  string: string;
  int: number;
  number: number;
  bool: boolean;
  user: User;
  member: GuildMember;
  channel: GuildChannel;
  role: Role;
};

type OptionValue<O extends CommandOption> = O extends { choices: readonly (infer C)[] } ? C : OptionValues[O['type']];
type MaybeMissing<O extends CommandOption> = O extends { default: string | number | boolean }
  ? false
  : O extends { required: false }
    ? true
    : false;

/** `ctx.options` for a list of options: optional ones without a default may be undefined. */
export type OptionsOf<Os extends readonly CommandOption[]> = {
  [O in Os[number] as O['name']]: MaybeMissing<O> extends true ? OptionValue<O> | undefined : OptionValue<O>;
};

/** A command declared through `bot.command`, so `ctx.options` is typed from its `options`. */
export type TypedCommand<Os extends readonly CommandOption[]> = Omit<Command, 'run' | 'options' | 'subcommands'> & {
  options: Os;
  run: (ctx: CommandContext & { options: OptionsOf<Os> }) => Promise<unknown>;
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
   * Runs after the bot first connects (or when the plugin is started later): register event listeners,
   * start timers. It can run more than once in one process: a plugin that's stopped and started again gets
   * its factory and setup called again, on the module already in memory (module-level variables keep their
   * values; keep state inside the factory, or reset it here).
   * A throw is logged; the plugin stays loaded (its commands work), only what setup didn't get to is
   * missing. Over 30 s, the bot stops waiting for it (it keeps running). A listener you attach to the
   * client that throws is logged under your plugin's name; the other listeners still run.
   * Whatever setup starts (timers, listeners on anything but the client, connections) must end when
   * `bot.signal` aborts, or in `stop`.
   */
  setup?: (ctx: PluginContext) => void | Promise<void>;
  /**
   * "Finish up." Runs when the plugin stops: clear timers, finish or hand off work in progress, flush state.
   * - Soft stop (an admin stops or disables it, while the bot keeps running): its commands and client
   *   listeners are already gone, and `bot.signal` hasn't aborted yet. It has up to 30 s, and may await
   *   work in progress (a sync under way); its running commands are waited for too. Then `bot.signal`
   *   aborts. Taking longer, or throwing, leaves it stopped but not cleanly: it can't start again until
   *   the bot restarts.
   * - Shutdown, restart, update, or a forced stop: `bot.signal` has already aborted, and it has 2 s.
   * The grace is a courtesy, not a guarantee (a crash or reboot cuts work off): stay safe when interrupted.
   */
  stop?: () => void | Promise<void>;
};

/** A plugin's declared settings. Read on use, so chat changes apply immediately. */
export type PluginConfig = {
  /**
   * The setting's value; pass a guild ID (`ctx.guildId`) for a `perGuild` setting (falls back to the
   * bot-wide value; null or none: the bot-wide value). A `required` one always has a value while the plugin
   * loads: the bot doesn't load it without (an admin can unset one while it runs, though).
   */
  get<T extends SettingValue = SettingValue>(key: string, guildId?: string | null): T | undefined;
};

/** What setup receives. Config, store and log are on the factory's `bot` object. */
export type PluginContext = {
  client: Client;
};

export type { AuditEntry, Json, SettingDef, SettingType, SettingValue, Store };

export type { Logger };

/** Core helpers handed to a plugin's factory. One object per plugin: config, store and log are its own. */
export type BotAPI = {
  /**
   * The plugin API version this bot implements: the bot's own "major.minor". Declare what your plugin
   * needs in its package.json, `"bitbot": { "api": "0.6" }`: same major, and at most this minor.
   */
  apiVersion: string;
  /**
   * The id this plugin runs under: what its package.json declares, unless root gave it another
   * (`!root plugins id`). Name it in messages ("`!admin config set ${bot.id} …`", "config/${bot.id}.yaml")
   * rather than hard-coding the declared one.
   */
  id: string;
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
   * "Out of time, drop it." Aborted when the plugin's time is up: at shutdown (before `stop` runs), at the
   * end of a soft stop's grace (after `stop` finished, or 30 s), at once on a forced stop, or when its load
   * failed or took too long (its code may still be running). Pass it to fetch() and friends, and end timers
   * and loops on it. After it aborts, this `bot` object refuses everything but logging (PluginStoppedError):
   * code still running then is refused, with a warning that it outlived its plugin.
   */
  signal: AbortSignal;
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
   * fluxer.js isn't covered by the bot's API version: it's a second version, declared separately. A plugin
   * states the fluxer.js versions it works with as a semver range in its package.json
   * (`"bitbot": { "fluxer": "3" }`), and isn't loaded on a bot whose fluxer.js is outside it. The bot moves
   * to a new fluxer.js major in a minor release (`!about` shows the version in use).
   */
  fluxer: typeof import('@fluxerjs/core');
  /**
   * The command prefix in a guild (its own, else the bot-wide one), for usage hints:
   * `bot.prefixFor(message.guildId)`. Guilds can each choose their prefix, so don't cache it.
   */
  prefixFor: (guildId?: string | null) => string;
  /**
   * Declare a command with typed options: returns it unchanged, but TypeScript then knows `ctx.options`
   * from the declaration (`{ name: 'amount', type: 'int' }` → `ctx.options.amount: number`).
   */
  command: <const Os extends readonly CommandOption[]>(command: TypedCommand<Os>) => Command;
  /** Another logger labelled as a plugin, for a named part of one. Usually `log` is enough. */
  createLogger: (name: string) => ReturnType<typeof createLogger>;
  /** Whether a user holds a bot role (permissions.yaml). root holds every role. */
  hasRole: typeof hasRole;
  /** The bot roles a user holds, sorted (for display). */
  rolesOf: (user: Parameters<typeof hasRole>[0]) => Promise<string[]>;
  /** Immunity: false when `target` outranks `actor` (root > admin > everyone). Check it before acting on a user. */
  canActOn: typeof canActOn;
  hasStaffFlag: typeof hasStaffFlag;
  /**
   * Low level, for what isn't a menu (reaction roles, a poll): call `press(userId, emoji, removed)` for
   * each reaction added to `message` (and taken off, with `removals`). Returns `stop()`; the plugin stopping
   * also ends it. Use `ctx.menu` for anything a person answers.
   */
  onReactions: (
    message: Message,
    press: (userId: string, emoji: string | null, removed: boolean) => void,
    options?: { removals?: boolean },
  ) => () => void;
  /** Whether a reaction's emoji name is `emoji` (the gateway may drop the variation selector, U+FE0F). */
  sameEmoji: (name: string | null | undefined, emoji: string) => boolean;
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
 * It may be called more than once in one process (stopped, then started again), each time with a new
 * `bot`: keep state inside it rather than at module level.
 */
export type PluginFactory = (bot: BotAPI) => Plugin | Promise<Plugin>;
