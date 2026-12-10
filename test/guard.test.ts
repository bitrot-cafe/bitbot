import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { Client } from '@fluxerjs/core';
import {
  blame,
  blameVia,
  currentPlugin,
  guardListeners,
  pluginFromStack,
  registerPluginDir,
  runAs,
  TimeoutError,
  withTimeout,
} from '../src/guard.js';

// The real Client, not a stub: the guard patches its methods, which must keep working.
const guarded = () => {
  const client = new Client();
  guardListeners(client);
  return client;
};
const quiet = async <T>(fn: () => Promise<T> | T) => {
  // The guard logs a listener's failure; keep the test output readable, and count the reports.
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  try {
    return { result: await fn(), logged };
  } finally {
    console.error = original;
  }
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a plugin's listener that throws or rejects is logged, and the other listeners still run", async () => {
  const client = guarded();
  const seen: string[] = [];
  runAs('local/bad', () => {
    client.on('messageCreate', () => {
      throw new Error('sync boom');
    });
    client.addListener('messageCreate', async () => {
      throw new Error('async boom');
    });
  });
  client.on('messageCreate', () => void seen.push('core'));
  runAs('local/good', () => client.prependListener('messageCreate', () => void seen.push('good')));
  const { logged } = await quiet(async () => {
    client.emit('messageCreate', {});
    await tick();
  });
  assert.deepEqual(seen, ['good', 'core']);
  assert.equal(logged.filter((l) => l.includes('local/bad') && l.includes('messageCreate')).length, 2, logged.join('\n'));
});

test('off/removeListener find the wrapped listener from the original; once works and is removable', async () => {
  const client = guarded();
  let calls = 0;
  const fn = () => void calls++;
  runAs('local/p', () => {
    client.on('x', fn);
    client.once('y', fn);
    client.prependOnceListener('z', fn);
  });
  assert.equal(client.listenerCount('x'), 1);
  client.off('x', fn);
  assert.equal(client.listenerCount('x'), 0);
  client.removeListener('y', fn);
  assert.equal(client.listenerCount('y'), 0);
  client.emit('z');
  client.emit('z');
  assert.equal(calls, 1, 'once fires once');
  assert.equal(client.listenerCount('z'), 0);
});

test('core listeners are left as they are, and the client still works through the patched methods', () => {
  const client = guarded();
  const fn = () => {};
  client.on('x', fn);
  assert.equal(client.listeners('x')[0], fn);
  assert.equal(client.guilds.size, 0);
  assert.equal(typeof client.setMaxListeners(20), 'object');
});

test('a listener runs as its plugin, so what it starts is attributed to it', async () => {
  const client = guarded();
  let inside: string | undefined;
  runAs('local/ctx', () => client.on('x', () => void (inside = currentPlugin())));
  client.emit('x');
  assert.equal(inside, 'local/ctx');
  assert.equal(currentPlugin(), undefined);
  // Through a timer it started:
  const later = await new Promise<string | undefined>((resolve) => runAs('local/t', () => setTimeout(() => resolve(currentPlugin()), 1)));
  assert.equal(later, 'local/t');
});

test('blame: a plugin frame on the stack (path or file URL, builtins too), else the running plugin', () => {
  const repo = join('/app/plugins/repos/gh-bitrotcafe-bitbotplugins');
  registerPluginDir(repo, 'gh-bitrotcafe-bitbotplugins');
  registerPluginDir(join(repo, 'whoami'), 'gh-bitrotcafe-bitbotplugins/whoami');
  registerPluginDir('/app/builtin/ping', 'builtin/ping');
  const stack = (...frames: string[]) => ['Error: x', ...frames.map((f) => `    at fn (${f}:1:1)`)].join('\n');
  assert.equal(
    pluginFromStack(stack('/app/node_modules/x/index.js', `${repo}/whoami/node_modules/y/z.js`)),
    'gh-bitrotcafe-bitbotplugins/whoami',
  );
  assert.equal(pluginFromStack(stack(`${pathToFileURL('/app/builtin/ping').href}/index.ts`)), 'builtin/ping');
  assert.equal(pluginFromStack(stack('/app/builtin/pingpong/index.ts')), undefined, 'a folder name prefix is not a match');
  assert.equal(pluginFromStack(stack('/app/src/index.ts')), undefined);
  // The message isn't a frame, even when it names a plugin folder (a core git error about a clone).
  assert.equal(
    pluginFromStack(`Error: git failed (128):\nfatal: not a git repository: ${repo}/whoami/.git\n    at git (/app/src/exec.ts:1:1)`),
    undefined,
  );

  const libraryOnly = new Error('ECONNRESET');
  libraryOnly.stack = stack('/app/node_modules/undici/lib/x.js');
  assert.equal(blame(libraryOnly), undefined);
  assert.equal(
    runAs('local/net', () => blame(libraryOnly)),
    'local/net',
  );
  const framed = new Error('x');
  framed.stack = stack('/app/builtin/ping/index.ts');
  assert.equal(
    runAs('local/net', () => blame(framed)),
    'builtin/ping',
    'a stack frame beats the context',
  );
  assert.deepEqual(
    runAs('local/net', () => blameVia(libraryOnly)),
    { plugin: 'local/net', via: 'context' },
  );
  assert.deepEqual(blameVia(framed), { plugin: 'builtin/ping', via: 'stack' });
});

test('withTimeout: passes results through, and rejects with TimeoutError when too slow', async () => {
  assert.equal(await withTimeout(Promise.resolve(1), 50, 'x'), 1);
  await assert.rejects(
    withTimeout(new Promise(() => {}), 20, 'loading'),
    (e) => e instanceof TimeoutError && /loading took longer/.test(e.message),
  );
});
