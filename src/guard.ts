import { AsyncLocalStorage } from 'node:async_hooks';
import { sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EventEmitter } from 'node:events';
import { createLogger } from './logger.js';

/*
 * Which plugin is running, and keeping one plugin's mistakes from taking down the bot or the others.
 *
 * Plugin code (import, factory, setup, stop, commands) runs inside `runAs(path, …)`. Node carries that
 * context into everything it starts: timers, promises, and listeners it attaches. So a crash can be blamed
 * on the plugin even when no frame of its code is on the stack (a failed network call often has only
 * library frames), and a listener attached by a plugin is wrapped however it reached the client
 * (ctx.client, message.client, a collector).
 *
 * The context also follows shared resources a plugin happened to create (a pooled connection opened by its
 * query), so stack frames from a plugin's folder are trusted first and the context is the fallback.
 */

const context = new AsyncLocalStorage<string>();

/** Run `fn` as plugin `path`: what it starts, and errors it causes, are attributed to the plugin. */
export const runAs = <T>(path: string, fn: () => T): T => context.run(path, fn);

/** The plugin whose code (or something it started) is running now, if any. */
export const currentPlugin = () => context.getStore();

/*
 * Cancellation. Each load of a plugin gets an AbortController (bot.signal, and ctx.signal for its commands),
 * aborted when the plugin stops: at shutdown, before its stop hook, or when its load took too long (its code
 * may still be running). Core commands get one aborted at shutdown.
 */
const controllers = new Map<string, AbortController>();
const core = new AbortController();
const aborted = (why: string) => new DOMException(why, 'AbortError');

/** A fresh signal for a load of plugin `path`. An earlier load's signal is aborted: that load is over. */
export function newPluginSignal(path: string): AbortSignal {
  controllers.get(path)?.abort(aborted('the plugin is being loaded again'));
  const controller = new AbortController();
  controllers.set(path, controller);
  return controller.signal;
}

/** Abort plugin `path`'s signal (no-op if it has none, or it's already aborted). */
export const abortPlugin = (path: string, why: string) => controllers.get(path)?.abort(aborted(why));

/** Abort every signal, plugins' and the core's: the bot is stopping. */
export function abortAll(why: string) {
  core.abort(aborted(why));
  for (const controller of controllers.values()) controller.abort(aborted(why));
}

/** The signal for code running as plugin `path`, or the core's. */
export const signalFor = (path: string | undefined) => (path && controllers.get(path)?.signal) || core.signal;

/** Plugin folders, absolute: dir -> plugin path. Filled before a plugin's code is imported. */
const folders = new Map<string, string>();
export const registerPluginDir = (dir: string, path: string) => void folders.set(dir, path);

/** The plugin whose folder (its own code or its node_modules) appears in a stack trace; the innermost one wins. */
export function pluginFromStack(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  // Frames only: a multi-line message may name a plugin folder (a core git error about a repo clone).
  for (const line of stack.split('\n').filter((l) => /^\s+at /.test(l))) {
    let best: [string, string] | undefined;
    for (const [dir, path] of folders) {
      const hit = line.includes(dir + sep) || line.includes(`${pathToFileURL(dir).href}/`);
      if (hit && (!best || dir.length > best[0].length)) best = [dir, path];
    }
    if (best) return best[1];
  }
  return undefined;
}

/**
 * Which plugin to blame for an error, and how it was found: a plugin frame on its stack (certain), else the
 * plugin whose code started what failed (inferred: the context also follows shared resources it created).
 */
export function blameVia(error: unknown): { plugin: string; via: 'stack' | 'context' } | undefined {
  const framed = pluginFromStack(error instanceof Error ? error.stack : undefined);
  if (framed) return { plugin: framed, via: 'stack' };
  const running = currentPlugin();
  return running ? { plugin: running, via: 'context' } : undefined;
}

/** The plugin to blame for an error, if any (see blameVia). */
export const blame = (error: unknown) => blameVia(error)?.plugin;

const ADD = ['on', 'addListener', 'prependListener', 'once', 'prependOnceListener'] as const;
const REMOVE = ['off', 'removeListener'] as const;
type Listener = (...args: unknown[]) => unknown;

/**
 * Wrap every listener a plugin attaches to `emitter` (the client): a throw or rejection is logged under the
 * plugin's name, and the other listeners for that event still run. Patches the instance's own methods, so
 * the class is untouched; core listeners (attached outside any plugin) are left as they are.
 */
export function guardListeners(emitter: EventEmitter) {
  const wrapped = new WeakMap<Listener, Map<string | symbol, Listener>>();
  // EventEmitter.once calls this.on internally: don't wrap that inner call again.
  let inside = 0;
  const target = emitter as unknown as Record<string, (event: string | symbol, fn: Listener) => unknown>;

  const wrap = (plugin: string, event: string | symbol, fn: Listener): Listener => {
    let byEvent = wrapped.get(fn);
    const existing = byEvent?.get(event);
    if (existing) return existing;
    const report = (error: unknown) => createLogger(plugin, 'plugin').error(`Listener for "${String(event)}" failed`, error);
    const guarded: Listener = function (this: unknown, ...args) {
      return runAs(plugin, () => {
        try {
          const result = fn.apply(this, args);
          if (result && typeof (result as Promise<unknown>).then === 'function') (result as Promise<unknown>).then(undefined, report);
          return result;
        } catch (error) {
          report(error);
        }
      });
    };
    if (!byEvent) wrapped.set(fn, (byEvent = new Map()));
    byEvent.set(event, guarded);
    return guarded;
  };

  for (const name of ADD) {
    const original = target[name]!;
    target[name] = function (this: unknown, event, fn) {
      const plugin = currentPlugin();
      if (!plugin || inside || typeof fn !== 'function') return original.call(this, event, fn);
      inside++;
      try {
        return original.call(this, event, wrap(plugin, event, fn));
      } finally {
        inside--;
      }
    };
  }
  for (const name of REMOVE) {
    const original = target[name]!;
    target[name] = function (this: unknown, event, fn) {
      return original.call(this, event, wrapped.get(fn)?.get(event) ?? fn);
    };
  }
}

/** Thrown by withTimeout. */
export class TimeoutError extends Error {}

/**
 * Wait for `promise` at most `ms`. On timeout, rejects with TimeoutError; the work itself can't be
 * cancelled and keeps running, so callers must ignore a late result.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    // Not unref'd: a hung promise holds nothing else open, and the timeout must still fire. Cleared on settling.
    timer = setTimeout(
      () => reject(new TimeoutError(`${what} took longer than ${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)}s`}`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
