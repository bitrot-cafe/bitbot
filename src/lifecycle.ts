import { utimes } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createLogger } from './logger.js';

/*
 * Shutdown and restart. index.ts registers what to clean up (plugins' stop hooks, the gateway
 * connection); anything can then call shutdown() or restart().
 */

const log = createLogger('core');
const hooks: (() => unknown)[] = [];
let stopping = false;

/** Run `fn` during shutdown, in registration order. */
export const onShutdown = (fn: () => unknown) => void hooks.push(fn);

/** Clean up and exit. Capped at 5 seconds so a hung disconnect can't block it. */
export async function shutdown(why: string, code = 0) {
  if (stopping) return;
  stopping = true;
  log.info(`Shutting down: ${why}`);
  setTimeout(() => process.exit(code), 5000).unref();
  for (const fn of hooks) {
    try {
      await fn();
    } catch (error) {
      log.error('Shutdown step failed', error);
    }
  }
  process.exit(code);
}

// For tests: replaces restart(), so a test can't exit the process or touch the source tree.
let restartOverride: ((why: string) => unknown) | null = null;
export const setRestartForTests = (fn: ((why: string) => unknown) | null) => void (restartOverride = fn);

/**
 * Restart the bot, e.g. to load changed plugins (ES modules can't be cleanly unloaded).
 * Under `tsx watch` (the dev container and `pnpm dev` set BITBOT_WATCH=1): the watcher doesn't restart a
 * process that exits, so touch the entry file instead; the watcher then stops this process (SIGTERM, the
 * normal shutdown) and starts a fresh one.
 * Otherwise (production, plain `pnpm start`): exit, and the container's restart policy
 * (`restart: unless-stopped`) or process manager starts it again. Without one, the bot stays stopped.
 */
export async function restart(why: string) {
  if (restartOverride) {
    await restartOverride(why);
    return;
  }
  if (process.env.BITBOT_WATCH === '1') {
    log.info(`Restarting (via the file watcher): ${why}`);
    const now = new Date();
    await utimes(fileURLToPath(new URL('./index.ts', import.meta.url)), now, now);
    return;
  }
  if (process.env.NODE_ENV !== 'production') {
    log.notice('Restarting by exiting: something (a container restart policy, a process manager) must start the bot again');
  }
  await shutdown(`restart: ${why}`);
}
