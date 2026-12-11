import { audit } from './audit.js';
import { enterSafeMode, safeMode } from './config.js';
import { checkCrashes, CRASH_LIMIT, CRASH_WINDOW_MS, recordCrash, restoreCrashes } from './crashes.js';
import { blame, blameVia, isStoppedRefusal } from './guard.js';
import { shutdown } from './lifecycle.js';
import { createLogger } from './logger.js';
import { disablePlugin } from './repos.js';

/*
 * The crash policy: what happens when the bot crashes (record it, exit), and at the next start (disable a
 * plugin that keeps crashing it, or start in safe mode). The records and the rules are in crashes.ts.
 */

const log = createLogger('core');
const loggerFor = (plugin: string | undefined) => (plugin ? createLogger(plugin, 'plugin') : log);

/**
 * Last-resort safety net for async code outside a command's try/catch (timers, callbacks): log instead of
 * letting Node kill the process, naming the plugin responsible when there is one (guard.ts). A truly
 * uncaught exception leaves the process in an unknown state, so log it and exit; the container's restart
 * policy brings the bot back. The crash is recorded first, so a plugin that keeps crashing the bot is
 * disabled at the next start (guardCrashLoop).
 */
export function installCrashHandlers() {
  process.on('unhandledRejection', (reason) => {
    if (isStoppedRefusal(reason)) return; // warned once per stop (guard.ts)
    loggerFor(blame(reason)).error('Unhandled promise rejection', reason);
  });
  let crashed = false;
  process.on('uncaughtException', async (error) => {
    // The bot refusing a stopped plugin's leftover code: its own doing, not an unknown state. Not a crash.
    if (isStoppedRefusal(error)) return;
    const blamed = blameVia(error);
    const plugin = blamed?.plugin;
    loggerFor(plugin).error(`Uncaught exception${plugin ? ` in plugin ${plugin}` : ''}, exiting`, error);
    if (crashed) return;
    crashed = true;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());
    // In safe mode no plugin ran, and safe mode can't help: not counted. Capped: the database may be what broke.
    const record = safeMode ? Promise.resolve() : recordCrash(plugin ?? null, blamed?.via);
    const recorded = record.then(() => true);
    const inTime = Promise.race([recorded, pause(2000).then(() => false)]).then((ok) => {
      // Otherwise a crash during a database outage leaves no hint of why it didn't count.
      if (!ok) log.warn("Couldn't record the crash within 2s (is the database down?); it won't count toward disabling a plugin");
    });
    await Promise.all([inTime, pause(1000)]); // and give the log channel a moment
    await shutdown('uncaught exception', 1);
  });
}

/** Act on recent crashes before loading plugins: disable a plugin that keeps crashing the bot, or start in safe mode. */
export async function guardCrashLoop() {
  if (safeMode) return;
  const verdict = await checkCrashes().catch((error) => {
    log.error("Can't read the crash records", error);
    return null;
  });
  if (!verdict) return;
  const span = `${CRASH_WINDOW_MS / 60_000} minutes`;
  for (const path of verdict.disable) {
    const records = verdict.behind[path] ?? [];
    // A frame of its code on the stack is certain; its context alone is inferred (it started what failed).
    const traced = records.filter((c) => c.via === 'stack').length;
    const how =
      traced === records.length
        ? 'traced by its stack frames'
        : traced === 0
          ? `all ${records.length} inferred from what it started`
          : `${traced} traced by stack frames, ${records.length - traced} inferred from what it started`;
    const why = `Disabled plugin ${path}: it crashed the bot ${records.length} times within ${span} (${how}). Re-enable it with \`root plugins enable ${path}\` once it's fixed`;
    try {
      if (!(await disablePlugin(path))) {
        log.info(`Plugin ${path} crashed the bot ${records.length} times within ${span}, but it's no longer enabled`);
        continue;
      }
      await audit('core', { action: 'plugin.disable', target: path, details: { by: 'crash guard', crashes: records.length, traced } });
    } catch (error) {
      // The database failed: keep its records, so the next start tries again.
      await restoreCrashes(records).catch(() => {});
      log.warn(`Couldn't disable crashing plugin ${path}`, { error: String(error) });
      continue;
    }
    log.error(why);
  }
  if (verdict.safeMode) {
    enterSafeMode(`the bot crashed ${CRASH_LIMIT} times within ${span}, not traced to a plugin`);
    log.error(
      `Starting in safe mode: ${CRASH_LIMIT} crashes within ${span} that couldn't be traced to a plugin. Check the logs; the next restart starts normally.`,
    );
  }
}
