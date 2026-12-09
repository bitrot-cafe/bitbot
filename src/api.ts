import * as fluxer from '@fluxerjs/core';
import { coreSettings } from './core-settings.js';
import { resolveLimit } from './instance.js';
import { createLogger } from './logger.js';
import { permissionLabel, permissionsIn } from './permissions.js';
import { canActOn, hasRole, hasStaffFlag, rolesOf } from './roles.js';
import { audit } from './audit.js';
import { newPluginSignal } from './guard.js';
import { botInviteUrl } from './invite.js';
import type { BotAPI, Command } from './plugin.js';
import { configFor } from './settings.js';
import { createStore } from './store.js';
import { API_VERSION } from './version.js';

/**
 * The object a plugin's factory receives. `path` is its allowlist path (logs); `id` its bitbot.id
 * (settings scope, store namespace, audit source). Adding to it is adding to the plugin API: keep it small.
 * The core doesn't wrap fluxer.js for its own sake (plugins have it as `fluxer`); a helper here earns its
 * place by fixing a library quirk, enforcing a bot policy (canActOn, permissionsIn), or doing what the
 * library lacks (resolveLimit). Plugin-specific data stays in the plugin.
 */
export function botApiFor(path: string, id: string): BotAPI {
  const scope = id;
  return {
    apiVersion: API_VERSION,
    config: configFor(scope),
    store: createStore(scope),
    log: createLogger(path, 'plugin'),
    signal: newPluginSignal(path),
    audit: (entry) => audit(scope, entry),
    fluxer,
    prefixFor: (guildId) => coreSettings.prefix(guildId),
    command: (command) => command as unknown as Command,
    createLogger: (name) => createLogger(name, 'plugin'),
    hasRole,
    rolesOf: async (user) => [...(await rolesOf(user))].sort(),
    canActOn,
    hasStaffFlag,
    permissionLabel,
    permissionsIn,
    inviteUrl: botInviteUrl,
    resolveLimit,
  };
}
