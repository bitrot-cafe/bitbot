import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client } from '@fluxerjs/core';
import { valid } from 'semver';
import { botApiFor } from './api.js';
import { audit } from './audit.js';
import { build } from './build.js';
import { coreSettings } from './core-settings.js';
import { approve, autoApproveLocal, depsState, install, type DepsInfo } from './deps.js';
import { createLogger, isDebug } from './logger.js';
import { badOptions } from './options.js';
import type { Command, Plugin, PluginFactory } from './plugin.js';
import type { PluginMeta } from './plugin-meta.js';
import {
  type BotCommand,
  commands,
  disabledPlugins,
  leaves,
  mounts,
  namesOf,
  plugins,
  requiredRolesOf,
  type LoadedPlugin,
} from './registry.js';
import { enabledPlugins, findPluginFolders, stoppedPlugins, type PluginFolder } from './repos.js';
import { BUILTIN_ROLES, unknownRoles } from './roles.js';
import { ensureConfigFile, missingText, needsFile, readConfigFile } from './plugin-config.js';
import { configFileName, defineSettings, forgetSettings, missingSettings } from './settings.js';
import { checkApiVersion, checkFluxerRange } from './version.js';
import { safeMode, safeModeReason } from './config.js';
import {
  abortAll,
  abortLoad,
  beginStop,
  closeLoad,
  newLoad,
  type PluginLoad,
  registerPluginDir,
  removeListeners,
  runAs,
  TimeoutError,
  withTimeout,
} from './guard.js';

/*
 * Plugin loading: at startup (loadPlugins) and while the bot runs (loadLate). Imports nothing that imports
 * it back: the !root / !admin groups plugin commands are mounted under come from the registry.
 */

const log = createLogger('plugins');

/** A loaded module's default export, checked to be a plugin factory's result. */
function asPlugin(value: unknown): Plugin {
  const p = value as Plugin;
  if (!p || !Array.isArray(p.commands)) throw new Error('index.ts must default-export a function returning { commands }');
  return p;
}

/**
 * Command names and aliases (at any depth) that can't work: lookups lower-case what the user wrote, so a
 * name with capitals is dead, and one with whitespace can't be one word; and two siblings answering to the
 * same name would shadow each other. Returns the offending paths, with why.
 */
export function badCommandNames(list: Command[], parent = ''): string[] {
  const at = (name: unknown) => JSON.stringify(parent ? `${parent} ${name}` : String(name));
  const seen = new Set<string>();
  return list.flatMap((c) => {
    const problems: string[] = [];
    const aliases: unknown[] = Array.isArray(c.aliases) ? c.aliases : c.aliases === undefined ? [] : [c.aliases];
    if (!Array.isArray(c.aliases) && c.aliases !== undefined) problems.push(`${at(c.name)} (aliases must be a list)`);
    for (const name of [c.name, ...aliases]) {
      if (typeof name !== 'string' || !name || name !== name.toLowerCase() || /\s/.test(name)) problems.push(at(name));
      else if (seen.has(name)) problems.push(`${at(name)} (used twice)`);
      else seen.add(name);
    }
    return [...problems, ...badCommandNames(c.subcommands ?? [], parent ? `${parent} ${c.name}` : String(c.name))];
  });
}

/** Roles whose core group a plugin command is mounted under (the groups themselves: registry `mounts`). */
const MOUNTED_ROLES = new Set(['root', 'admin']);

/** Where a plugin command is registered: "" (top level), or "admin" when mounted under that group. */
const mountOf = (c: Command) => (c.requiredRole && MOUNTED_ROLES.has(c.requiredRole) ? c.requiredRole : '');

/** A plugin command's path once registered: "access", or "admin access" when mounted. */
export const pathOf = (c: Command) => [mountOf(c), c.name].filter(Boolean).join(' ');

/** Every path a plugin command answers to: pathOf, and the same for each alias. */
export const pathsOf = (c: Command) => namesOf(c).map((n) => [mountOf(c), n].filter(Boolean).join(' '));

/** Top-level paths (and one level down) that `commands` answer to, aliases included; `keep` filters the children. */
const pathsIn = (keep: (sub: BotCommand) => boolean) =>
  new Set(
    [...commands.values()].flatMap((c) =>
      namesOf(c).flatMap((name) => [name, ...(c.subcommands ?? []).filter(keep).flatMap((s) => namesOf(s).map((n) => `${name} ${n}`))]),
    ),
  );

/** Every command path the core owns: "help", "version", "admin", "admin config", ... */
export const corePaths = () => pathsIn((s) => !s.origin);

type Candidate = { path: string; commands: Command[] };

/**
 * Plugins that claim the same command (or a core command) can't safely load together: a configuration
 * mistake, so every plugin involved is disabled and the clash gets noticed rather than half-working.
 * Returns path -> reason.
 */
export function findClashes(candidates: Candidate[], coreNames: Set<string>) {
  const prefix = coreSettings.prefix();
  const reasons = new Map<string, string>();
  const flag = (paths: string[], reason: string) => {
    for (const p of paths) reasons.set(p, reasons.get(p) ?? reason);
  };
  const byCommand = new Map<string, string[]>();
  for (const c of candidates) {
    for (const cmd of new Set(c.commands.flatMap(pathsOf))) byCommand.set(cmd, [...(byCommand.get(cmd) ?? []), c.path]);
  }
  for (const [cmd, paths] of byCommand) {
    if (coreNames.has(cmd)) flag(paths, `\`${prefix}${cmd}\` is a core command`);
    else if (paths.length > 1) flag(paths, `\`${prefix}${cmd}\` is provided by ${paths.join(' and ')}`);
  }
  return reasons;
}

/** Enabled plugins that share a bitbot.id (their settings and data would mix): path -> reason. */
export function findDuplicateIds(folders: { path: string; id?: string }[]) {
  const byId = new Map<string, string[]>();
  for (const f of folders) if (f.id) byId.set(f.id, [...(byId.get(f.id) ?? []), f.path]);
  const reasons = new Map<string, string>();
  for (const [id, paths] of byId) {
    if (paths.length > 1) for (const p of paths) reasons.set(p, `the id "${id}" is used by ${paths.join(' and ')} (enable only one)`);
  }
  return reasons;
}

type Prepared = Plugin & { folder: PluginFolder; meta: PluginMeta; load: PluginLoad };
/** `waiting`: for root to approve its dependencies; `blocked`: for a required setting. Neither is an error. */
type Outcome = { plugin: Prepared } | { reason: string; waiting?: true; blocked?: 'settings' };

/** Enabled plugins waiting for root to approve their dependencies (asked once connected, see approvals.ts). */
export const awaitingApproval = new Map<string, { folder: PluginFolder; info: DepsInfo }>();

/**
 * How long (ms) a plugin's import + factory, and its setup, may take; its stop at shutdown (and on a forced
 * stop); and the grace a soft stop gives it to finish what it's doing. An object so tests can shorten them.
 */
export const timeouts = { load: 30_000, stop: 2_000, grace: 30_000 };

/**
 * Plugins that can't load again until the bot restarts, and why: a load that timed out (its import and
 * factory may still be running), a stop that didn't finish (its work may still be running), or files that
 * changed since it was loaded (the module in memory is the old one).
 */
const needsRestart = new Map<string, string>();

/** What each plugin loaded in this process was loaded from (package.json and lockfile), to spot changes. */
const loadedFrom = new Map<string, string>();
/** How many times plugin `path` was loaded in this process (its module was imported at the first). */
const loadCount = new Map<string, number>();
/** Whether plugin `path` has been loaded at least `times` times in this process. */
export const loadedBefore = (path: string, times = 1) => (loadCount.get(path) ?? 0) >= times;

/**
 * Everything short of registering one plugin: metadata, API check, dependencies (installed if approved),
 * settings, then the import. Its code runs only at the import, after every check passed.
 */
async function prepare(folder: PluginFolder): Promise<Outcome> {
  const { path, meta } = folder;
  if (!meta) return { reason: folder.problem ?? 'unreadable package.json' };
  const blocked = needsRestart.get(path);
  if (blocked) return { reason: `${blocked}; restart the bot to load it` };
  // Checked before import, so an incompatible plugin's code never runs (unless BITBOT_DEBUG=true).
  const check = checkApiVersion(meta.api);
  if (check.status === 'incompatible') {
    if (!isDebug()) return { reason: `${check.reason}. Update the plugin, or set BITBOT_DEBUG=true to load it anyway` };
    createLogger(path, 'plugin').warn(`Loading anyway (DEBUG mode): ${check.reason}`);
  }
  // fluxer.js is a second version, declared separately (version.ts); the same DEBUG escape applies.
  const fluxer = checkFluxerRange(meta.fluxer);
  if (fluxer.status === 'incompatible') {
    if (!isDebug()) return { reason: `${fluxer.reason}. Update the plugin, or set BITBOT_DEBUG=true to load it anyway` };
    createLogger(path, 'plugin').warn(`Loading anyway (DEBUG mode): ${fluxer.reason}`);
  }
  // Dependencies: never installed without root's approval of this exact lockfile (deps.ts).
  let deps = await depsState(folder);
  if (deps.state === 'problem') return { reason: deps.problem };
  // Loaded earlier in this process (then stopped): the module in memory is what runs again. If its
  // package.json or lockfile changed since, that would be old code under new settings or dependencies.
  // What it declares: the id root gave it isn't part of it (changing that id starts it again, no restart).
  const declared = { ...meta, id: meta.declaredId ?? meta.id, declaredId: undefined };
  const from = `${JSON.stringify(declared)}\n${deps.state === 'none' ? '' : deps.info.lockHash}`;
  if (loadedFrom.has(path) && loadedFrom.get(path) !== from)
    return { reason: 'its package.json or dependencies changed since it was loaded; restart the bot to load the new version' };
  if (deps.state === 'approve' && folder.source === 'local' && autoApproveLocal()) {
    await approve(path, deps.info.lockHash, 'BITBOT_AUTO_INSTALL_LOCAL_DEPS');
    await audit('core', {
      action: 'plugin.approve',
      target: path,
      details: { by: 'BITBOT_AUTO_INSTALL_LOCAL_DEPS', packages: deps.info.total, scripts: deps.info.allowed },
    });
    log.notice(`Dependencies of ${path} approved automatically (BITBOT_AUTO_INSTALL_LOCAL_DEPS)`);
    deps = { state: 'install', info: deps.info };
  }
  if (deps.state === 'approve') {
    awaitingApproval.set(path, { folder, info: deps.info });
    return { reason: `waiting for bot root to approve its dependencies (\`root plugins approve ${path}\`)`, waiting: true };
  }
  if (deps.state === 'install') {
    try {
      await install(folder, deps.info);
    } catch (error) {
      return { reason: `couldn't install its dependencies: ${(error as Error).message}` };
    }
  }
  const settings = await declareSettings(meta, path);
  if (settings.problem) return { reason: settings.problem };
  // A required setting with no value blocks loading. Its settings stay declared, so !admin config can set
  // them (from package.json: safe), and `admin plugins start` then loads it.
  const missing = missingMessage(meta);
  if (missing)
    return { reason: `${missing}${settings.unwritable && needsFile(meta) ? ` (${settings.unwritable})` : ''}`, blocked: 'settings' };
  // Its code runs from here on, as this plugin (guard.ts): what it starts and breaks is blamed on it.
  registerPluginDir(folder.dir, path);
  // Stack frames name the real path: a symlinked folder is registered under both.
  const real = await realpath(folder.dir).catch(() => folder.dir);
  if (real !== folder.dir) registerPluginDir(real, path);
  const plog = createLogger(path, 'plugin');
  // This load: its signal, listeners and commands (guard.ts). A failure below closes it.
  const load = newLoad(path);
  let run: Promise<Plugin> | undefined;
  try {
    run = runAs(load, async () => {
      // Imported once per process: a plugin started again after a stop runs its factory on the same module.
      const factory: PluginFactory = (await import(pathToFileURL(join(folder.dir, 'index.ts')).href)).default;
      if (typeof factory !== 'function') throw new Error('index.ts must default-export a function: (bot) => plugin');
      return asPlugin(await factory(botApiFor(path, meta.id, load)));
    });
    // Not covering the dependency install above: npm can legitimately take longer. A load that times out
    // can't be cancelled; its late result is dropped here, and its code runs until the next restart.
    const plugin = await withTimeout(run, timeouts.load, 'loading');
    const bad = badCommandNames(plugin.commands);
    const badOpts = bad.length ? [] : badOptions(plugin.commands);
    if (bad.length || badOpts.length) {
      closeLoad(load, "it wasn't loaded");
      forgetSettings(meta.id);
      return {
        reason: bad.length
          ? `command names and aliases must be one lower-case word, each used once: ${bad.join(', ')}`
          : `its command options are declared wrong: ${badOpts.join('; ')}`,
      };
    }
    loadedFrom.set(path, from);
    loadCount.set(path, (loadCount.get(path) ?? 0) + 1);
    return { plugin: { ...plugin, folder, meta, load } };
  } catch (error) {
    if (error instanceof TimeoutError) {
      needsRestart.set(path, 'it took too long to load earlier');
      closeLoad(load, 'its load took too long');
      plog.error(`Not loaded: ${error.message}. Its code may keep running until the bot restarts`);
      // The race already handled the promise: without this, a failure after the timeout leaves no trace.
      run?.catch((late) => plog.error('Loading failed after the bot stopped waiting', late));
      // Its settings stay declared: its code may still be running, and reading them.
      return { reason: `took too long to load (over ${timeouts.load / 1000}s)` };
    }
    // Its factory may have started something before failing.
    loadedFrom.set(path, from); // imported: starting it again would reuse this module
    closeLoad(load, "it wasn't loaded");
    forgetSettings(meta.id);
    plog.error('Failed to load plugin', error);
    return { reason: `failed to load: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Declare a plugin's settings from its package.json and config file; no plugin code runs. The file is
 * created on first load, then read. A bad value or malformed file is a `problem` that keeps it from loading,
 * rather than letting it run on a value it didn't expect. Also used for a plugin stopped at startup, so its
 * settings can be changed before it's started.
 */
export async function declareSettings(meta: PluginMeta, path: string): Promise<{ problem?: string; unwritable: string | null }> {
  const plog = createLogger(path, 'plugin');
  const generated = await ensureConfigFile(meta);
  const unwritable = generated.unwritable;
  for (const warning of [unwritable, generated.warning]) if (warning) plog.warn(warning);
  if (generated.example)
    plog.notice(
      `${meta.title}'s settings changed: config/${meta.id}.example.yaml has the current template; compare it with ${configFileName(meta.id)}`,
    );
  const file = await readConfigFile(meta);
  for (const warning of file.warnings) plog.warn(warning);
  if (file.problems.length) return { problem: file.problems.join('; '), unwritable };
  // Declared before the plugin runs, so its factory can read them.
  const problems = defineSettings(meta.id, meta.config ?? {}, { file: file.values, oneOf: meta.requireOneOf });
  if (problems.length) {
    forgetSettings(meta.id);
    return { problem: `invalid settings: ${problems.join('; ')}`, unwritable };
  }
  return { unwritable };
}

/**
 * Why a plugin can't load for lack of settings, naming each one and where it's set; '' if nothing's missing.
 * Its settings must be declared (defineSettings).
 */
export function missingMessage(meta: PluginMeta) {
  const { keys, groups } = missingSettings(meta.id);
  return missingText(meta, keys, groups);
}

/**
 * The bot's copy of a plugin's command tree, each level labelled as the plugin's. Fields the bot works out
 * (BotCommand) are dropped from what the plugin wrote: only the bot sets them.
 */
function adopt(command: Command, path: string, load: PluginLoad): BotCommand {
  const { origin: _o, requiredRoles: _r, load: _l, ...own } = command as BotCommand;
  return {
    ...own,
    origin: path,
    load,
    ...(command.options ? { options: command.options.map((o) => ({ ...o, ...(o.choices ? { choices: [...o.choices] } : {}) })) } : {}),
    ...(command.subcommands ? { subcommands: command.subcommands.map((c) => adopt(c, path, load)) } : {}),
  };
}

/** Add a prepared plugin's commands (mounted under !root / !admin when role-gated) and list it as loaded. */
function register({ folder, meta, ...prepared }: Prepared) {
  const { path } = folder;
  // The plugin's default cooldown applies to its top-level commands (subcommands inherit theirs).
  const plugin = {
    ...prepared,
    commands: prepared.commands.map((c) =>
      adopt(c.cooldown === undefined && meta.cooldown !== undefined ? { ...c, cooldown: meta.cooldown } : c, path, prepared.load),
    ),
  };
  for (const command of plugin.commands) {
    // Role-gated commands live under the role's group (!admin access), so they're grouped the same way everywhere.
    const mounted = !!command.requiredRole && MOUNTED_ROLES.has(command.requiredRole);
    const group = mounted ? mounts[command.requiredRole!] : undefined;
    // commands.ts sets the mounts; without them the command would land top-level, unlike pathOf says.
    if (mounted && !group)
      throw new Error(`the !${command.requiredRole} group isn't registered (import commands.ts before loading plugins)`);
    const siblings = group ? group.subcommands! : [...commands.values()];
    const taken = new Set(siblings.flatMap(namesOf));
    const clash = namesOf(command).find((n) => taken.has(n));
    if (clash) {
      const as = clash === command.name ? '' : ` (its alias "${clash}")`;
      log.warn(`Plugin "${path}": command "${pathOf(command)}"${as} already exists, skipping it (DEBUG mode).`);
      continue;
    }
    if (group) group.subcommands!.push(command);
    else commands.set(command.name, command);
  }
  // A role the plugin requires but doesn't declare can't be found in permissions.yaml's checks; say so.
  const declared = new Set([...BUILTIN_ROLES, ...(meta.roles ?? [])]);
  const undeclared = [...new Set(plugin.commands.flatMap(leaves).flatMap(requiredRolesOf))].filter((r) => !declared.has(r));
  if (undeclared.length) {
    createLogger(path, 'plugin').warn(
      `Requires bot role(s) its package.json doesn't declare ("bitbot": { "roles": [...] }): ${undeclared.join(', ')}`,
    );
  }
  const loaded = { ...plugin, path, source: folder.source, repo: folder.repo, meta };
  plugins.push(loaded);
  log.info(`Loaded plugin ${meta.title} v${meta.version} from ${path} (${plugin.commands.length} commands)`);
  return loaded;
}

/**
 * Load the enabled plugins (TypeScript, run by tsx). Folders and their package.json are checked before
 * any plugin code runs; a broken plugin is logged and skipped. Clashing plugins are all disabled (see
 * findClashes, findDuplicateIds); with BITBOT_DEBUG=true the first one loaded wins instead.
 */
export async function loadPlugins() {
  if (safeMode) {
    log.warn(
      `SAFE MODE (${safeModeReason}): no plugins are loaded. Disable the one causing trouble, then restart${safeModeReason === 'BITBOT_SAFE_MODE=true' ? ' without BITBOT_SAFE_MODE' : ''}.`,
    );
    return;
  }
  // Every plugin's fluxer.js range is checked against this; if it can't be read, none load (version.ts).
  if (valid(build.fluxer) === null) {
    const why = `Couldn't read the installed fluxer.js version ("${build.fluxer}"): no plugin can be checked against it, so none load. Reinstall the bot's dependencies.`;
    log.error(why);
  }
  const folders = await findPluginFolders().catch((error) => {
    log.warn("Can't read the plugin folders; starting without plugins", { error: String(error) });
    return [];
  });
  // Enabled plugins with their stopped marks, in one read: if it fails, nothing loads.
  const enabled = await enabledPlugins().catch((error) => {
    log.error("Can't read the enabled plugins from the database; starting without plugins", error);
    return new Map<string, null>();
  });
  const off = (path: string, reason: string, title?: string, waiting = false) => {
    if (waiting) createLogger(path, 'plugin').warn(`Not loaded yet: ${reason}`);
    else createLogger(path, 'plugin').error(`Not loaded: ${reason}`);
    disabledPlugins.push({ path, title, reason });
  };
  // Stopped by an admin: enabled, but left out (and not in the clash and duplicate checks).
  const stopped = (path: string) => !!enabled.get(path);
  for (const path of enabled.keys()) {
    if (stopped(path)) {
      log.info(`Not loading ${path}: it's stopped`);
      const folder = folders.find((f) => f.path === path);
      disabledPlugins.push({ path, title: folder?.title, reason: STOPPED });
      // Its settings, so they can be changed while it's stopped (often why it was stopped).
      if (folder?.meta) {
        const { problem } = await declareSettings(folder.meta, path);
        if (problem) createLogger(path, 'plugin').warn(`Its settings can't be read while it's stopped: ${problem}`);
      }
    } else if (!folders.some((f) => f.path === path)) off(path, 'enabled, but not found (removed from disk?)');
  }
  const toLoad = folders.filter((f) => enabled.has(f.path) && !stopped(f.path));
  const duplicates = isDebug() ? new Map<string, string>() : findDuplicateIds(toLoad);
  const seen = new Set<string>();

  // Pass 1: checks, dependencies, settings, import.
  const candidates: Prepared[] = [];
  for (const folder of toLoad) {
    const id = folder.meta?.id;
    const duplicate =
      duplicates.get(folder.path) ?? (id && seen.has(id) ? `the id "${id}" is already loaded (DEBUG mode: first one wins)` : undefined);
    if (duplicate) {
      off(folder.path, duplicate, folder.title);
      continue;
    }
    if (id) seen.add(id);
    const outcome = await prepare(folder);
    if ('reason' in outcome) off(folder.path, outcome.reason, folder.title, outcome.waiting || !!outcome.blocked);
    else candidates.push(outcome.plugin);
  }

  // Pass 2: refuse command clashes (unless debugging), then register.
  const clashes = isDebug()
    ? new Map<string, string>()
    : findClashes(
        candidates.map((c) => ({ path: c.folder.path, commands: c.commands })),
        corePaths(),
      );
  for (const c of candidates) {
    const clash = clashes.get(c.folder.path);
    if (clash) {
      closeLoad(c.load, "it wasn't loaded");
      forgetSettings(c.meta.id);
      off(c.folder.path, `${clash}. Disable one of them, or set BITBOT_DEBUG=true to load the first`, c.meta.title);
    } else register(c);
  }

  // Roles in permissions.yaml that neither the core nor any plugin present (enabled or not) declares:
  // most likely a typo, which would silently grant nothing.
  const unknown = unknownRoles(folders.flatMap((f) => f.meta?.roles ?? []));
  if (unknown.length) log.warn(`permissions.yaml has role(s) nothing declares (typo?): ${unknown.join(', ')}`);
}

/** The reason a stopped plugin isn't loaded (shown by list and info). */
export const STOPPED = 'stopped by an admin';

/** Every command path registered now, plugins' and aliases included: "help", "admin access", ... */
const registeredPaths = () => pathsIn(() => true);

/** Why a late load didn't happen. `refused`: it can't coexist with what's loaded (clash, duplicate id). */
export type LateFailure = { reason: string; refused?: true; waiting?: true; blocked?: 'settings' };

const inFlight = new Map<string, Promise<LateFailure | null>>();

/**
 * Load one enabled plugin while the bot runs (after its dependencies were approved, or on enable), and run
 * its setup. Returns why it didn't load, or null. Two calls for the same plugin at once share one load (no
 * two installs in one folder), and a load waits for a stop of the same plugin in progress (serial).
 */
export function loadLate(folder: PluginFolder, client: Client): Promise<LateFailure | null> {
  const running = inFlight.get(folder.path);
  if (running) return running;
  const load = serial(folder.path, () => doLoadLate(folder, client)).finally(() => inFlight.delete(folder.path));
  inFlight.set(folder.path, load);
  return load;
}

async function doLoadLate(folder: PluginFolder, client: Client): Promise<LateFailure | null> {
  if (plugins.some((p) => p.path === folder.path)) return null;
  // Stopped by an admin: only `admin plugins start` (which clears the mark first) loads it, whatever asks.
  if ((await stoppedPlugins()).has(folder.path)) {
    awaitingApproval.delete(folder.path);
    return { reason: `it's stopped: \`${coreSettings.prefix()}admin plugins start ${folder.path}\` loads it` };
  }
  if (safeMode) return { reason: `safe mode is on (${safeModeReason}): it loads at the next normal start` };
  const failed = (f: LateFailure) => {
    // What list and approve show from now on.
    const entry = { path: folder.path, title: folder.title, reason: f.reason };
    const i = disabledPlugins.findIndex((d) => d.path === folder.path);
    if (i >= 0) disabledPlugins[i] = entry;
    else disabledPlugins.push(entry);
    if (!f.waiting) awaitingApproval.delete(folder.path);
    createLogger(folder.path, 'plugin').warn(`Not loaded: ${f.reason}`);
    return f;
  };
  const twin = plugins.find((p) => p.meta.id === folder.id);
  if (twin) return failed({ reason: `the id "${folder.id}" is already loaded from ${twin.path}`, refused: true });
  const outcome = await prepare(folder);
  if ('reason' in outcome) return failed(outcome);
  const clash = isDebug()
    ? undefined
    : findClashes([{ path: folder.path, commands: outcome.plugin.commands }], registeredPaths()).get(folder.path);
  if (clash) {
    closeLoad(outcome.plugin.load, "it wasn't loaded");
    forgetSettings(outcome.plugin.meta.id);
    return failed({ reason: clash.replace('is a core command', 'already exists'), refused: true });
  }
  const loaded = register(outcome.plugin);
  awaitingApproval.delete(folder.path);
  const i = disabledPlugins.findIndex((d) => d.path === folder.path);
  if (i >= 0) disabledPlugins.splice(i, 1);
  await runSetup(loaded, client);
  return null;
}

/** Loads and stops of one plugin, one at a time (path -> the last one queued). */
const queues = new Map<string, Promise<unknown>>();
function serial<T>(path: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(path) ?? Promise.resolve()).then(work, work);
  const tail = next.then(
    () => {},
    () => {},
  );
  queues.set(path, tail);
  void tail.then(() => queues.get(path) === tail && queues.delete(path));
  return next;
}

/** How a stop went. `loaded`: it was running. `problem`: it didn't finish cleanly (it now needs a restart to start). */
export type Unloaded = { loaded: boolean; problem?: string };

/**
 * Soft stop: take a loaded plugin out of the running bot without a restart. Cooperative: the core cuts off
 * what passes through it, then asks the plugin to end the rest.
 * 1. No new work: its commands are unregistered and its client listeners taken off.
 * 2. Finish up: wait for its running commands and its `stop` hook, up to `timeouts.grace`. Its signal is
 *    not aborted yet, so a job under way can finish. With `force`: the signal aborts at once and the hook
 *    gets `timeouts.stop`.
 * 3. Over: its signal aborts and its `bot` object closes (leftover code gets PluginStoppedError).
 * If step 2 doesn't finish (out of time, or the hook threw), its work may still be running: it can't start
 * again until the bot restarts. `stoppedReason`: what list and info show for it (none when it was disabled).
 * Store the stopped/disabled mark first, so a crash during the wait doesn't bring it back.
 */
export function unloadPlugin(path: string, { force = false, stoppedReason }: { force?: boolean; stoppedReason?: string } = {}) {
  return serial(path, () => doUnload(path, force, stoppedReason));
}

async function doUnload(path: string, force: boolean, stoppedReason: string | undefined): Promise<Unloaded> {
  const i = plugins.findIndex((p) => p.path === path);
  if (i < 0) return { loaded: false };
  const p = plugins[i]!;
  const { load } = p;
  const plog = createLogger(path, 'plugin');
  beginStop(load, 'the plugin was stopped');
  unregister(p);
  removeListeners(load);
  if (force) abortLoad(load, 'the plugin was stopped');
  const budget = force ? timeouts.stop : timeouts.grace;
  let failed: unknown;
  const stop = p.stop;
  const hook = stop
    ? runAs(load, async () => stop()).catch((error) => {
        failed = error;
      })
    : Promise.resolve();
  let problem: string | undefined;
  try {
    await withTimeout(Promise.all([load.settled(), hook]), budget, 'stopping');
  } catch {
    problem = `it didn't finish within ${budget / 1000}s`;
  }
  if (failed !== undefined) {
    plog.error('Stop failed', failed);
    problem ??= `its stop hook failed: ${failed instanceof Error ? failed.message : String(failed)}`;
  }
  closeLoad(load, 'the plugin was stopped');
  plugins.splice(plugins.indexOf(p), 1);
  if (stoppedReason) {
    const entry = { path, title: p.meta.title, reason: stoppedReason };
    const at = disabledPlugins.findIndex((d) => d.path === path);
    if (at >= 0) disabledPlugins[at] = entry;
    else disabledPlugins.push(entry);
  }
  if (problem) {
    needsRestart.set(path, `it didn't stop cleanly (${problem})`);
    plog.warn(`Stopped, but not cleanly: ${problem}. Its work may still be running; it can't start again until the bot restarts`);
  } else plog.info('Stopped');
  return { loaded: true, ...(problem ? { problem } : {}) };
}

/** A disabled plugin is gone from the lists, the approval queue and settings (unload it first). */
export function forgetPlugin(path: string, id: string | undefined) {
  const at = disabledPlugins.findIndex((d) => d.path === path);
  if (at >= 0) disabledPlugins.splice(at, 1);
  awaitingApproval.delete(path);
  if (id && !plugins.some((p) => p.meta.id === id)) forgetSettings(id);
}

/** Take a plugin's commands out of the registry (top-level, and mounted under !admin / !root). */
function unregister(p: LoadedPlugin) {
  for (const command of p.commands) {
    const mounted = !!command.requiredRole && MOUNTED_ROLES.has(command.requiredRole);
    const group = mounted ? mounts[command.requiredRole!] : undefined;
    if (group?.subcommands) {
      const at = group.subcommands.indexOf(command);
      if (at >= 0) group.subcommands.splice(at, 1);
    } else if (commands.get(command.name) === command) commands.delete(command.name);
  }
}

/** Run each plugin's setup hook. Call once, after the first Ready. One plugin failing doesn't stop the others. */
export async function startPlugins(client: Client) {
  // A copy: a stop while a setup is awaited takes its plugin out of the live list, which would skip the next.
  for (const p of [...plugins]) if (!p.load.stopping) await runSetup(p, client);
}

/** Plugins whose setup ran (a late load during startPlugins' loop would otherwise run twice). */
const setUp = new WeakSet<LoadedPlugin>();

async function runSetup(p: LoadedPlugin, client: Client) {
  if (setUp.has(p)) return;
  setUp.add(p);
  if (!p.setup) return;
  const setup = p.setup;
  const plog = createLogger(p.path, 'plugin');
  const run = runAs(p.load, async () => setup({ client }));
  try {
    await withTimeout(run, timeouts.load, 'setup');
  } catch (error) {
    // A slow setup keeps running; the bot just stops waiting for it, so the next plugins get theirs.
    if (error instanceof TimeoutError) {
      plog.warn(`${error.message}; carrying on without waiting for it`);
      run.catch((late) => plog.error('Setup failed after the bot stopped waiting', late));
    } else plog.error('Setup failed', error);
  }
}

/**
 * Abort every signal (bot.signal, ctx.signal), then run every plugin's stop hook (shutdown), all at once, each given timeouts.stop: one slow plugin
 * can't use up the shutdown budget. Errors are logged and don't block the others.
 */
export async function stopPlugins() {
  // Signals first: long work ends early, and stop hooks find their plugin already told to wind down.
  abortAll('the bot is shutting down');
  await Promise.all(
    plugins.map(async (p) => {
      const stop = p.stop;
      if (!stop) return;
      try {
        await withTimeout(
          runAs(p.load, async () => stop()),
          timeouts.stop,
          'stop',
        );
      } catch (error) {
        createLogger(p.path, 'plugin').error('Stop failed', error);
      }
    }),
  );
}
