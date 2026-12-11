import type { Command, Plugin } from './plugin.js';
import type { PluginMeta } from './plugin-meta.js';
import type { PluginSource } from './repos.js';
import type { PluginLoad } from './guard.js';

/**
 * A command as the bot holds it: what its author wrote (a plugin's own objects are copied, never changed),
 * plus what the bot works out. Plugins never see or set these fields.
 */
export type BotCommand = Omit<Command, 'subcommands'> & {
  subcommands?: BotCommand[];
  /** The plugin (its path) the command comes from; undefined for the core. */
  origin?: string;
  /** The load of that plugin it belongs to: runs as it, and is refused once it's stopping. */
  load?: PluginLoad;
  /** Once resolved (inherit): every bot role this command and its parents require. */
  requiredRoles?: string[];
};

/** A built-in group of commands (Core, Admin), shown in help like a plugin. */
export type Module = { id: string; title: string; description?: string; commands: BotCommand[] };

/** Built-in modules, in display order. Filled by commands.ts. */
export const modules: Module[] = [];

/**
 * A loaded plugin. `path` is its allowlist path ("builtin/ping", "local/mine", "gh-bitrotcafe-bitbotplugins/whoami");
 * `meta` is its package.json; `repo` the managed repo it came from, if any.
 */
export type LoadedPlugin = Omit<Plugin, 'commands'> & {
  commands: BotCommand[];
  path: string;
  source: PluginSource;
  repo?: string;
  meta: PluginMeta;
  /** This load (guard.ts): its signal, listeners and running commands. */
  load: PluginLoad;
};

/** Loaded plugins, in load order. */
export const plugins: LoadedPlugin[] = [];

/** Enabled plugins that weren't loaded, and why (shown by !root plugins list). */
export const disabledPlugins: { path: string; title?: string; reason: string }[] = [];

/** The core groups (by role) plugin commands requiring that role are mounted under. Set by commands.ts. */
export const mounts: Record<string, BotCommand> = {};

/** Every top-level command, by name: built-ins plus those from plugins. Aliases aren't keys (see lookup). */
export const commands = new Map<string, BotCommand>();

/** The names a command answers to: its own, then its aliases. */
export const namesOf = (c: Pick<Command, 'name' | 'aliases'>) => [c.name, ...(c.aliases ?? [])];

/** The command in `list` answering to `name` (its name or an alias). Names win over aliases. */
const answering = (list: Iterable<BotCommand>, name: string) => {
  let alias: BotCommand | undefined;
  for (const c of list) {
    if (c.name === name) return c;
    alias ??= c.aliases?.includes(name) ? c : undefined;
  }
  return alias;
};

/** The top-level command answering to `name` (lower case). */
export const lookup = (name: string) => commands.get(name) ?? answering(commands.values(), name);

/*
 * Subcommands. A command can be a group (`subcommands`) instead of, or as well as, having `run`.
 * Children inherit their parent's restrictions, and their name becomes the full path ("admin status").
 */

const union = <T>(a: T[] = [], b: T[] = []) => [...new Set([...a, ...b])];

/** Every bot role a command requires: its own and (once resolved) its parents'. */
export const requiredRolesOf = (c: BotCommand) => c.requiredRoles ?? (c.requiredRole ? [c.requiredRole] : []);

function inherit(parent: BotCommand, child: BotCommand): BotCommand {
  return {
    ...child,
    name: `${parent.name} ${child.name}`,
    requiredRoles: union(requiredRolesOf(parent), requiredRolesOf(child)),
    origin: child.origin ?? parent.origin,
    load: child.load ?? parent.load,
    guildOnly: parent.guildOnly || child.guildOnly,
    cooldown: child.cooldown ?? parent.cooldown,
    userPermissions: union(parent.userPermissions, child.userPermissions),
    botPermissions: union(parent.botPermissions, child.botPermissions),
  };
}

/**
 * Find the deepest (sub)command matching `name` + `args`. Returns it with its inherited restrictions,
 * the remaining args, and the command path's words as typed (lower case; aliases kept) and their count.
 * Null if `name` isn't a command.
 */
export function resolveCommand(name: string, args: string[]) {
  let command = lookup(name.toLowerCase());
  if (!command) return null;
  const typed = [name.toLowerCase()];
  while (command.subcommands && args[0] !== undefined) {
    const word = args[0].toLowerCase();
    const child = answering(command.subcommands, word);
    if (!child) break;
    command = inherit(command, child);
    typed.push(word);
    args = args.slice(1);
  }
  return { command, args, depth: typed.length, typed };
}

/** Every runnable command under `command` (itself if it has `run`), with inherited restrictions. */
export function leaves(command: BotCommand): BotCommand[] {
  const own = command.run ? [command] : [];
  return [...own, ...(command.subcommands ?? []).flatMap((child) => leaves(inherit(command, child)))];
}
