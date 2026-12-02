import { Client, Events } from '@fluxerjs/core';
import { askApprovals } from './approvals.js';
import './commands.js'; // the core commands (registers them)
import { build } from './build.js';
import { databaseUrl, instance, token } from './config.js';
import { loadCooldowns, startCooldownPruning } from './cooldown.js';
import { coreSettingProblems, coreSettings } from './core-settings.js';
import { guardCrashLoop, installCrashHandlers } from './crash-guard.js';
import { closeDb, describeUrl, initDb, setPoolErrorHandler } from './db/index.js';
import { handleMessage } from './dispatch.js';
import { guardListeners } from './guard.js';
import { trackGuilds } from './guilds.js';
import { writeHelpPage } from './help.js';
import { botInviteUrl } from './invite.js';
import { onShutdown, shutdown } from './lifecycle.js';
import { loadPlugins, startPlugins, startupWarnings, stopPlugins } from './loader.js';
import { attachLogChannel, checkLogChannel, createLogger } from './logger.js';
import { disabledPlugins, plugins } from './registry.js';
import { prepareRepos } from './repos.js';
import { loadApplicationOwner, loadPermissions, setRolesClient } from './roles.js';
import { loadSettings } from './settings.js';
import { startStatus } from './status.js';

/* Startup: configuration, the client, the database, plugins, login. The parts live in their own modules. */

const log = createLogger('core');

if (!token) {
  log.error('FLUXER_BOT_TOKEN is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
// A core setting's env value of the wrong type (e.g. DEBUG=*) is a configuration mistake: say so and stop,
// rather than silently running with the default.
if (coreSettingProblems.length) {
  log.error(`Invalid environment: ${coreSettingProblems.join('; ')}`);
  process.exit(1);
}
// Who administers the bot. A broken permissions.yaml stops the bot: guessing could grant too much.
try {
  const from = loadPermissions();
  log.info(from ? `Bot roles from ${from}` : 'No permissions.yaml: the application owner alone is bot root');
} catch (error) {
  log.error((error as Error).message);
  process.exit(1);
}

// Self-hosted instances publish their endpoints at /.well-known/fluxer; fromDiscovery reads them.
// A bare hostname is fine; https:// is assumed.
// No waitForGuilds: it has no timeout, so one guild that never arrives would hold back Ready forever.
// Guilds listed in READY are in client.guilds at Ready anyway (unavailable ones as stubs).
const client = instance ? await Client.fromDiscovery(instance.includes('://') ? instance : `https://${instance}`) : new Client();
setRolesClient(client);
// Prompts and paged lists each hold reaction listeners for a while; more than Node's default of 10 at once
// is normal here, not a leak.
client.setMaxListeners(50);
// A listener a plugin attaches (however it reached the client) is wrapped: its errors are logged under the
// plugin's name and don't stop the other listeners (guard.ts).
guardListeners(client);
// Errors the library reports (a failed gateway dispatch, an auth failure): logged, not an unhandled rejection.
client.on(Events.Error, (error) => log.error('Client error', error));

// Crashes: logged under the plugin responsible, recorded, then exit (crash-guard.ts).
installCrashHandlers();

// Clean-up on shutdown or restart: plugins first, then the gateway connection.
onShutdown(stopPlugins);
onShutdown(() => client.destroy());
onShutdown(closeDb); // last: plugins may still write while stopping
// Containers stop with SIGTERM (Ctrl+C sends SIGINT). Node ignores both unless we handle them.
// Registered before login so a stop during startup is handled too.
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => shutdown(`${signal} received`));

// The owner (always bot root) is looked up at every Ready; the first Ready's setup waits for it.
let ownerLookup: Promise<void> = Promise.resolve();
client.on(Events.Ready, () => {
  ownerLookup = loadApplicationOwner(client).catch((error) => void log.error('Could not look up the application owner', error));
  log.info(`Logged in as ${client.user?.username} (prefix "${coreSettings.prefix()}", bitbot ${build.version} @ ${build.commit})`);
  checkLogChannel(client);
  if (disabledPlugins.length) {
    // Repeated now that we're connected, so it reaches the log channel (load-time logs can't).
    log.warn(`${disabledPlugins.length} plugin(s) not loaded`, {
      plugins: disabledPlugins.map((p) => `${p.path}: ${p.reason}`),
    });
  }
  for (const warning of startupWarnings) log.warn(warning);
  const undeclared = plugins.filter((p) => !p.meta.api).map((p) => p.path);
  if (undeclared.length) {
    log.notice(`${undeclared.length} plugin(s) don't declare a bot API version`, { plugins: undeclared });
  }
  writeHelpPage(client.user?.username ?? 'Bot');
  if (client.guilds.size === 0) {
    log.info(`Not in any guilds yet. Add the bot with:\n${botInviteUrl(client)}`);
  }
});

// Plugin setup hooks run once, on the first connect (not on reconnects). Then plugins waiting for their
// dependencies to be approved are asked about (that needs the owner, for a DM when there's no log channel).
client.once(Events.Ready, async () => {
  await startPlugins(client);
  await ownerLookup;
  void askApprovals(client);
});

client.on(Events.MessageCreate, (message) => handleMessage(message, client.user?.id));

// Database first: settings (and plugins' config/storage) live there. A failed migration is fatal,
// since running against a half-migrated schema is worse than not starting.
try {
  setPoolErrorHandler((error) => log.warn('Database connection error; the pool will reconnect', { error: error.message }));
  const { backend, applied } = await initDb(databaseUrl);
  await loadSettings();
  await loadCooldowns();
  startCooldownPruning();
  log.info(`Database: ${backend} (${describeUrl(databaseUrl)})${applied.length ? `, applied ${applied.join(', ')}` : ''}`);
} catch (error) {
  log.error(`Can't open the database (${describeUrl(databaseUrl)})`, error);
  process.exit(1);
}

attachLogChannel(client);
await prepareRepos(); // make the repo clones match the database
await guardCrashLoop();
await loadPlugins();
startStatus(client);
trackGuilds(client);
await client.login(token);
