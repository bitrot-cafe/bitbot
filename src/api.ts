import * as fluxer from '@fluxerjs/core';
import { coreSettings } from './core-settings.js';
import { resolveLimit } from './instance.js';
import { createLogger } from './logger.js';
import { permissionLabel, permissionsIn } from './permissions.js';
import { canActOn, hasRole, hasStaffFlag, rolesOf } from './roles.js';
import { audit } from './audit.js';
import { type PluginLoad, PluginStoppedError, runAs } from './guard.js';
import { botInviteUrl } from './invite.js';
import type { BotAPI, Command } from './plugin.js';
import { onReactions, sameEmoji } from './reactions.js';
import { configFor } from './settings.js';
import { createStore, type Store } from './store.js';
import { API_VERSION } from './version.js';

/**
 * The object a plugin's factory receives. `path` is its allowlist path (logs); `id` its bitbot.id
 * (settings scope, store namespace, audit source). Adding to it is adding to the plugin API: keep it small.
 * The core doesn't wrap fluxer.js for its own sake (plugins have it as `fluxer`); a helper here earns its
 * place by fixing a library quirk, enforcing a bot policy (canActOn, permissionsIn), or doing what the
 * library lacks (resolveLimit). Plugin-specific data stays in the plugin.
 *
 * It belongs to one load of the plugin. Once that load is stopped (closed), everything that reads or acts
 * for the plugin throws PluginStoppedError: leftover code (a timer it didn't end) can't carry on with empty
 * settings or write stale data, and the crash handlers let that error pass. Logging and the helpers that
 * hold no plugin data (fluxer, prefixFor, command, sameEmoji, permissionLabel, permissionsIn) keep working.
 */
export function botApiFor(path: string, id: string, load: PluginLoad): BotAPI {
  const scope = id;
  /** `fn`, refused once the load is closed. */
  const open =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      if (load.closed) throw new PluginStoppedError(load);
      return fn(...args);
    };
  const config = configFor(scope);
  return {
    apiVersion: API_VERSION,
    id,
    config: { get: open(config.get) as BotAPI['config']['get'] },
    store: closing(createStore(scope), open),
    log: createLogger(path, 'plugin'),
    signal: load.signal,
    audit: open((entry) => audit(scope, entry)),
    fluxer,
    prefixFor: (guildId) => coreSettings.prefix(guildId),
    command: (command) => command as unknown as Command,
    createLogger: (name) => createLogger(name, 'plugin'),
    hasRole: open(hasRole),
    rolesOf: open(async (user) => [...(await rolesOf(user))].sort()),
    canActOn: open(canActOn),
    hasStaffFlag: open(hasStaffFlag),
    // As the plugin, whoever calls it: its listeners are the plugin's, so its stop takes them off.
    onReactions: open((message, press, options) => runAs(load, () => onReactions(message.client, message.id, press, options))),
    sameEmoji,
    permissionLabel,
    permissionsIn,
    inviteUrl: open(botInviteUrl),
    resolveLimit: open(resolveLimit),
  };
}

/** A store whose every call (and the stores .guild() / .user() narrow to) goes through `open`. */
function closing(store: Store, open: <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => R): Store {
  return {
    get: open(store.get) as Store['get'],
    set: open(store.set),
    delete: open(store.delete),
    list: open(store.list) as Store['list'],
    guild: open((guildId: string) => closing(store.guild(guildId), open)),
    user: open((userId: string) => closing(store.user(userId), open)),
  };
}
