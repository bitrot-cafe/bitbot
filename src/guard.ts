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

/**
 * One load of a plugin: what its code runs as. Its signal, its client listeners and its running commands
 * hang off it, and a stop closes it. Starting the plugin again makes a new load, so leftover code from an
 * earlier one (a timer it didn't end) is still told apart: its load is closed.
 */
export class PluginLoad {
  readonly controller = new AbortController();
  /** Aborted when the load starts stopping (before its grace): open menus end then (menu.ts). Internal. */
  readonly winding = new AbortController();
  /** No new work: its commands and listeners are gone (a stop is waiting for it to finish). */
  stopping = false;
  /** Over: its `bot` object refuses calls, listeners can't be attached. */
  closed = false;
  /** The leftover-code warning was given (once per stop). */
  warned = false;
  /** Listeners it attached to a guarded emitter (the client), until they're removed or fire once. */
  readonly listeners = new Set<{ emitter: EventEmitter; event: string | symbol; fn: Listener; release: () => void }>();
  /** Its commands (and async event handlers) running now, and who waits for them to end. */
  runs = 0;
  private idle: (() => void)[] = [];
  constructor(readonly path: string) {}
  get signal() {
    return this.controller.signal;
  }
  /** Count a command run while `work` runs. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    this.runs++;
    try {
      return await work();
    } finally {
      if (--this.runs === 0) for (const wake of this.idle.splice(0)) wake();
    }
  }
  /** Resolves once none of its commands are running. */
  settled(): Promise<void> {
    return this.runs === 0 ? Promise.resolve() : new Promise((resolve) => this.idle.push(resolve));
  }
}

/** Thrown at code of a closed load that calls its `bot` object or attaches a listener (crash-guard.ts lets it pass). */
export class PluginStoppedError extends Error {
  constructor(readonly load: PluginLoad) {
    super(`plugin ${load.path} was stopped`);
    this.name = 'PluginStoppedError';
  }
}

/** Is `error` the bot refusing a stopped plugin's leftover code? Warns once per stop. */
export function isStoppedRefusal(error: unknown): boolean {
  // Also wrapped once by the plugin (new Error('…', { cause })).
  const refusal = error instanceof PluginStoppedError ? error : (error as { cause?: unknown } | null)?.cause;
  if (!(refusal instanceof PluginStoppedError)) return false;
  const { load } = refusal;
  if (!load.warned) {
    load.warned = true;
    createLogger(load.path, 'plugin').warn(
      `${load.path} is still running code after it was stopped (a timer or connection it didn't end on bot.signal); restart the bot to end it`,
    );
  }
  return true;
}

/** The latest load of each plugin. */
const loads = new Map<string, PluginLoad>();
const context = new AsyncLocalStorage<PluginLoad>();

/** A new load of plugin `path`. An earlier load is closed and its signal aborted: that load is over. */
export function newLoad(path: string): PluginLoad {
  const earlier = loads.get(path);
  if (earlier) closeLoad(earlier, 'the plugin is being loaded again');
  const load = new PluginLoad(path);
  loads.set(path, load);
  return load;
}

/** The latest load of plugin `path`. */
export const loadOf = (path: string) => loads.get(path);

/** Run `fn` as a plugin load (or the latest load of a path): what it starts, and errors it causes, are attributed to it. */
export const runAs = <T>(load: PluginLoad | string, fn: () => T): T =>
  context.run(typeof load === 'string' ? (loads.get(load) ?? newLoad(load)) : load, fn);

/** Run `fn` as the core: outside any plugin's load, whatever called it (a shared listener attached lazily). */
export const asCore = <T>(fn: () => T): T => context.exit(fn);

/** The load whose code (or something it started) is running now, if any. */
export const currentLoad = () => context.getStore();
/** The plugin whose code (or something it started) is running now, if any. */
export const currentPlugin = () => context.getStore()?.path;

/*
 * Cancellation. Each load has an AbortController (bot.signal, and ctx.signal for its commands), aborted when
 * the plugin stops: soft stop (at the end of the grace, or at once with --force), shutdown, or a load that
 * failed or took too long (its code may still be running). Core commands get one aborted at shutdown.
 */
const core = new AbortController();
const aborted = (why: string) => new DOMException(why, 'AbortError');

/** A fresh signal for a load of plugin `path` (tests; the loader uses newLoad). */
export const newPluginSignal = (path: string) => newLoad(path).signal;

/** Abort a load's signal (no-op if it's already aborted). Takes a path: its latest load. */
export function abortLoad(load: PluginLoad | string | undefined, why: string) {
  const l = typeof load === 'string' ? loads.get(load) : load;
  if (l && !l.signal.aborted) l.controller.abort(aborted(why));
}
/** Take a load's listeners off their emitters (no new events reach it). */
export function removeListeners(load: PluginLoad) {
  // Each record is one attached copy (its own wrapper), so one removal each.
  for (const { emitter, event, fn, release } of [...load.listeners]) {
    emitter.removeListener(event, fn);
    release();
  }
  load.listeners.clear();
}

/** A load starts stopping: no new work, and its open menus end (they wait on a person, not on work). */
export function beginStop(load: PluginLoad, why: string) {
  load.stopping = true;
  if (!load.winding.signal.aborted) load.winding.abort(aborted(why));
}

/**
 * A command run's own signal: aborted with `parent`, until `detach()` (the run ended). After that it never
 * fires, and it and its listeners are garbage: nothing of the run stays on the long-lived parent.
 * (AbortSignal.any isn't enough: a combined signal with a listener lives as long as its source.)
 */
export function runSignal(parent: AbortSignal) {
  const controller = new AbortController();
  const relay = () => controller.abort(parent.reason);
  if (parent.aborted) relay();
  else parent.addEventListener('abort', relay, { once: true });
  return { signal: controller.signal, detach: () => parent.removeEventListener('abort', relay) };
}

/** End a load: no new work, listeners off, signal aborted, `bot` closed. */
export function closeLoad(load: PluginLoad, why: string) {
  beginStop(load, why);
  removeListeners(load);
  abortLoad(load, why);
  load.closed = true;
}

/** Abort every signal, plugins' and the core's: the bot is stopping. */
export function abortAll(why: string) {
  core.abort(aborted(why));
  for (const load of loads.values()) abortLoad(load, why);
}

/** The signal for core code (a plugin's commands use their load's). */
export const coreSignal = () => core.signal;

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
const ONCE = new Set(['once', 'prependOnceListener']);
const REMOVE = ['off', 'removeListener'] as const;
type Listener = (...args: unknown[]) => unknown;

/**
 * Wrap every listener a plugin attaches to `emitter` (the client): a throw or rejection is logged under the
 * plugin's name, and the other listeners for that event still run. Each is recorded under the plugin's
 * load, so a stop can take them all off (removeListeners); a closed load can't attach new ones. Patches the
 * instance's own methods, so the class is untouched; core listeners (attached outside any plugin) are left
 * as they are.
 */
export function guardListeners(emitter: EventEmitter) {
  /**
   * Original listener -> event -> the wrappers attached for it, oldest first. One per attach: the same
   * function attached twice (or with on and once) is two copies, each removed and recorded on its own.
   */
  const attached = new WeakMap<Listener, Map<string | symbol, Listener[]>>();
  const copiesOf = (fn: Listener, event: string | symbol) => {
    let byEvent = attached.get(fn);
    if (!byEvent) attached.set(fn, (byEvent = new Map()));
    let copies = byEvent.get(event);
    if (!copies) byEvent.set(event, (copies = []));
    return copies;
  };
  // EventEmitter.once calls this.on internally: don't wrap that inner call again.
  let inside = 0;
  const target = emitter as unknown as Record<string, (event: string | symbol, fn: Listener) => unknown>;

  const wrap = (load: PluginLoad, event: string | symbol, fn: Listener, once: boolean): Listener => {
    const report = (error: unknown) => {
      if (isStoppedRefusal(error)) return;
      createLogger(load.path, 'plugin').error(`Listener for "${String(event)}" failed`, error);
    };
    const guarded: Listener = function (this: unknown, ...args) {
      if (once) rec.release();
      if (load.closed) return; // removed at the stop; this is a call already under way
      return runAs(load, () => {
        try {
          const result = fn.apply(this, args);
          // An async handler is counted like a command: a graceful stop waits for it to finish.
          if (result && typeof (result as Promise<unknown>).then === 'function')
            load.run(() => Promise.resolve(result)).then(undefined, report);
          return result;
        } catch (error) {
          report(error);
        }
      });
    };
    const copies = copiesOf(fn, event);
    const rec = {
      emitter,
      event,
      fn: guarded,
      release: () => {
        load.listeners.delete(rec);
        const at = copies.indexOf(guarded);
        if (at >= 0) copies.splice(at, 1);
      },
    };
    copies.push(guarded);
    load.listeners.add(rec);
    records.set(guarded, rec);
    return guarded;
  };
  const records = new WeakMap<Listener, { release: () => void }>();

  for (const name of ADD) {
    const original = target[name]!;
    target[name] = function (this: unknown, event, fn) {
      const load = currentLoad();
      if (!load || inside || typeof fn !== 'function') return original.call(this, event, fn);
      // Leftover code of a stopped plugin: refused (crash-guard.ts lets this error pass, with a warning).
      // While a stop waits (stopping), a running command may still attach one (a reaction prompt): the close
      // takes it off with the rest.
      if (load.closed) throw new PluginStoppedError(load);
      inside++;
      try {
        return original.call(this, event, wrap(load, event, fn, ONCE.has(name)));
      } finally {
        inside--;
      }
    };
  }
  for (const name of REMOVE) {
    const original = target[name]!;
    target[name] = function (this: unknown, event, fn) {
      // Node removes the most recently added copy: so do we.
      const copy = attached.get(fn)?.get(event)?.at(-1);
      if (!copy) return original.call(this, event, fn);
      records.get(copy)?.release();
      return original.call(this, event, copy);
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
