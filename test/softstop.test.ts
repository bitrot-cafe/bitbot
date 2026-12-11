import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Client } from '@fluxerjs/core';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
const root = await mkdtemp(join(tmpdir(), 'bitbot-softstop-'));
process.env.BITBOT_PLUGINS_DIR = root;
process.env.BITBOT_CONFIG_DIR = `${root}/config`; // never the checkout's config/
const { loadLate, timeouts, unloadPlugin } = await import('../src/loader.js');
const { parseMeta } = await import('../src/plugin-meta.js');
const { guardListeners, isStoppedRefusal, PluginStoppedError, runAs } = await import('../src/guard.js');
const { commands, mounts, plugins, resolveCommand } = await import('../src/registry.js');
const { migrate, openDb, setDb } = await import('../src/db/index.js');

const db = openDb('sqlite::memory:');
before(async () => {
  await migrate(db);
  setDb(db);
  // commands.ts sets the mounts; a stand-in admin group is enough here.
  mounts.admin = { name: 'admin', description: '', subcommands: [] };
});
after(async () => {
  setDb(null);
  await db.destroy();
});
const saved = { ...timeouts };
beforeEach(() => Object.assign(timeouts, saved));

// A real client, guarded like the bot's: listeners a plugin attaches are recorded under its load.
const client = new Client();
guardListeners(client);
const g = globalThis as any;
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A local plugin from `source` (an index.ts body); its folder's package.json can be rewritten with `extra`. */
async function plugin(name: string, source: string, extra: object = {}) {
  const dir = join(root, 'local', name);
  await mkdir(dir, { recursive: true });
  const pkg = JSON.stringify({ version: '1.0.0', ...extra, bitbot: { api: '0.6', fluxer: '3', id: name } });
  await writeFile(join(dir, 'package.json'), pkg);
  await writeFile(join(dir, 'index.ts'), source);
  const parsed = parseMeta(pkg);
  assert.ok(parsed && 'meta' in parsed);
  return { path: `local/${name}`, dir, source: 'local' as const, meta: parsed.meta, id: name, title: name };
}

test('stop: commands (top-level and mounted) and listeners go at once; stop runs once, then the signal aborts and bot is closed; others untouched', async () => {
  const a = await plugin(
    'alpha',
    `export default (bot) => {
      const g = globalThis as any;
      g.alphaBot = bot;
      g.alphaFactory = (g.alphaFactory ?? 0) + 1;
      return {
        commands: [
          { name: 'alpha', description: 'x', run: async () => {} },
          { name: 'tool', description: 'x', requiredRole: 'admin', run: async () => {} },
        ],
        setup: ({ client }) => {
          g.alphaSetup = (g.alphaSetup ?? 0) + 1;
          client.on('alphaEvent', () => void (g.alphaEvents = (g.alphaEvents ?? 0) + 1));
        },
        stop: async () => {
          g.alphaStops = (g.alphaStops ?? 0) + 1;
          g.alphaAbortedAtStop = bot.signal.aborted;
          await bot.store.set('flushed', true); // still open during stop
        },
      };
    };\n`,
  );
  const b = await plugin('beta', `export default () => ({ commands: [{ name: 'beta', description: 'x', run: async () => {} }] });\n`);
  assert.equal(await loadLate(a, client), null);
  assert.equal(await loadLate(b, client), null);
  assert.ok(resolveCommand('alpha', []));
  assert.ok(mounts.admin!.subcommands!.some((c) => c.name === 'tool'));
  client.emit('alphaEvent');
  assert.equal(g.alphaEvents, 1);

  const bot = g.alphaBot;
  assert.deepEqual(await unloadPlugin('local/alpha'), { loaded: true });
  assert.equal(resolveCommand('alpha', []), null);
  assert.ok(!mounts.admin!.subcommands!.some((c) => c.name === 'tool'));
  client.emit('alphaEvent');
  assert.equal(g.alphaEvents, 1, 'its listener is gone');
  assert.equal(client.listenerCount('alphaEvent'), 0);
  assert.equal(g.alphaStops, 1);
  assert.equal(g.alphaAbortedAtStop, false, 'stop runs before the signal aborts (graceful)');
  assert.equal(bot.signal.aborted, true);
  assert.throws(() => bot.store.guild('1'), PluginStoppedError);
  assert.throws(() => bot.store.get('x'), PluginStoppedError);
  assert.throws(() => bot.config.get('x'), PluginStoppedError);
  bot.log.info('logging still works');
  // The other plugin is untouched.
  assert.ok(resolveCommand('beta', []));
  assert.ok(plugins.some((p) => p.path === 'local/beta'));
  assert.deepEqual(await unloadPlugin('local/alpha'), { loaded: false });

  // Started again: factory and setup run again, with a new bot whose signal is live.
  assert.equal(await loadLate(a, client), null);
  assert.equal(g.alphaFactory, 2);
  assert.equal(g.alphaSetup, 2);
  assert.notEqual(g.alphaBot, bot);
  assert.equal(g.alphaBot.signal.aborted, false);
  assert.ok(resolveCommand('alpha', []));
  client.emit('alphaEvent');
  assert.equal(g.alphaEvents, 2);
  await unloadPlugin('local/alpha');
});

test('graceful: a running command and a job awaited by stop finish (and can still write) before bot closes; no new command reaches it meanwhile', async () => {
  const p = await plugin(
    'gentle',
    `export default (bot) => {
      const g = globalThis as any;
      g.gentleBot = bot;
      let job: Promise<void> | undefined;
      return {
        commands: [{ name: 'gentle', description: 'x', run: async (ctx) => {
          job = new Promise((resolve) => (g.finishJob = resolve)).then(() => bot.store.set('job', 'done'));
          await new Promise((resolve) => (g.finishCommand = resolve));
          g.commandSawAbort = ctx.signal.aborted;
          await bot.store.set('command', 'done');
        } }],
        stop: async () => { await job; },
      };
    };\n`,
  );
  assert.equal(await loadLate(p, client), null);
  const command = resolveCommand('gentle', [])!.command;
  const ran = command.load!.run(() => runAs(command.load!, () => command.run!({ signal: command.load!.signal } as never)));
  await tick();
  const stopping = unloadPlugin('local/gentle');
  await tick();
  assert.equal(resolveCommand('gentle', []), null, 'no new command reaches it while it winds down');
  assert.equal(g.gentleBot.signal.aborted, false);
  g.finishCommand();
  await ran;
  g.finishJob();
  assert.deepEqual(await stopping, { loaded: true });
  assert.equal(g.commandSawAbort, false);
  assert.equal(g.gentleBot.signal.aborted, true);
  const { createStore } = await import('../src/store.js');
  assert.equal(await createStore('gentle').get('job'), 'done');
  assert.equal(await createStore('gentle').get('command'), 'done');
});

test('graceful: an async event handler mid-await at the stop finishes, and can still write', async () => {
  const p = await plugin(
    'handler',
    `export default (bot) => ({ commands: [], setup: ({ client }) => {
      client.on('slowEvent', async () => {
        await new Promise((resolve) => ((globalThis as any).finishHandler = resolve));
        await bot.store.set('handled', true);
      });
    } });\n`,
  );
  assert.equal(await loadLate(p, client), null);
  client.emit('slowEvent');
  await tick();
  const stopping = unloadPlugin('local/handler');
  await tick();
  g.finishHandler();
  assert.deepEqual(await stopping, { loaded: true });
  const { createStore } = await import('../src/store.js');
  assert.equal(await createStore('handler').get('handled'), true);
});

test('out of time, or a stop that throws: stopped, but not cleanly; it can start again only after a restart', async () => {
  timeouts.grace = 50;
  const slow = await plugin(
    'slowstop',
    `export default (bot) => ({ commands: [], stop: () => new Promise((resolve) => bot.signal.addEventListener('abort', resolve)) });\n`,
  );
  assert.equal(await loadLate(slow, client), null);
  const { problem } = await unloadPlugin('local/slowstop');
  assert.match(problem ?? '', /didn't finish within 0.05s/);
  assert.ok(!plugins.some((p) => p.path === 'local/slowstop'));
  assert.match((await loadLate(slow, client))?.reason ?? '', /didn't stop cleanly .*restart the bot to load it/);

  const thrower = await plugin('throwstop', `export default () => ({ commands: [], stop: () => { throw new Error('nope'); } });\n`);
  assert.equal(await loadLate(thrower, client), null);
  assert.match((await unloadPlugin('local/throwstop')).problem ?? '', /its stop hook failed: nope/);
  assert.match((await loadLate(thrower, client))?.reason ?? '', /didn't stop cleanly/);
});

test('--force: the signal aborts at once, stop gets timeouts.stop', async () => {
  timeouts.stop = 50;
  const p = await plugin(
    'forced',
    `export default (bot) => ({ commands: [], stop: () => { (globalThis as any).forcedAbortedAtStop = bot.signal.aborted; } });\n`,
  );
  assert.equal(await loadLate(p, client), null);
  assert.deepEqual(await unloadPlugin('local/forced', { force: true }), { loaded: true });
  assert.equal(g.forcedAbortedAtStop, true);
});

test("leftover code of a stopped load: bot calls and new listeners are refused with a marked error (warned once); a new load isn't affected", async (t) => {
  const warns = t.mock.method(console, 'warn', () => {});
  const p = await plugin(
    'leftover',
    // Its setup starts a timer it never ends: it fires after the stop, in the old load's context.
    `export default (bot) => {
      const g = globalThis as any;
      g.leftoverBots = [...(g.leftoverBots ?? []), bot];
      return { commands: [], setup: ({ client }) => {
        if (g.leftoverBots.length > 1) return;
        setTimeout(() => {
          try { client.on('x', () => {}); } catch (e) { g.leftoverAttachError = e; }
        }, 30);
      } };
    };\n`,
  );
  assert.equal(await loadLate(p, client), null);
  await unloadPlugin('local/leftover');
  assert.equal(await loadLate(p, client), null); // started again: a new load
  const [old, current] = g.leftoverBots;

  // The crash handlers ask isStoppedRefusal: true means "let it pass" (no exit, no crash record).
  let error: unknown;
  try {
    old.config.get('x');
  } catch (e) {
    error = e;
  }
  assert.ok(isStoppedRefusal(error));
  await tick(40);
  assert.ok(isStoppedRefusal(g.leftoverAttachError), 'the old load attaching a listener is refused');
  assert.equal(client.listenerCount('x'), 0);
  await assert.rejects(
    Promise.resolve().then(() => old.store.set('k', 1)),
    PluginStoppedError,
  );
  assert.equal(warns.mock.calls.filter((c) => String(c.arguments[0]).includes('still running code after it was stopped')).length, 1);
  assert.equal(isStoppedRefusal(new Error('other')), false);
  assert.ok(isStoppedRefusal(new Error('wrapped by the plugin', { cause: error })));

  // The new load is open.
  await current.store.set('k', 2);
  assert.equal(current.signal.aborted, false);
  await unloadPlugin('local/leftover');
});

test("a plugin whose package.json changed since it was loaded doesn't start until a restart", async () => {
  const p = await plugin('changed', `export default () => ({ commands: [] });\n`);
  assert.equal(await loadLate(p, client), null);
  await unloadPlugin('local/changed');
  const edited = await plugin('changed', `export default () => ({ commands: [] });\n`, { version: '1.1.0' });
  assert.match((await loadLate(edited, client))?.reason ?? '', /package\.json or dependencies changed since it was loaded/);
});

test('listener records: released by off and when a once listener fires; a core listener survives a plugin stop', async () => {
  const p = await plugin('listens', `export default () => ({ commands: [] });\n`);
  assert.equal(await loadLate(p, client), null);
  const load = plugins.find((x) => x.path === 'local/listens')!.load;
  const fn = () => {};
  runAs(load, () => {
    client.on('rec', fn);
    client.once('rec1', () => {});
  });
  assert.equal(load.listeners.size, 2);
  client.off('rec', fn);
  client.emit('rec1');
  assert.equal(load.listeners.size, 0);
  // Attached again after the off, and twice: recorded, and every copy is removed at the stop.
  runAs(load, () => {
    client.on('rec', fn);
    client.on('rec', fn);
  });
  assert.equal(load.listeners.size, 2, 'each copy is its own record');
  assert.equal(client.listenerCount('rec'), 2);
  // Fable's probes: once fires then on; on twice then off once; on and once with one function.
  const f = () => {};
  runAs(load, () => {
    client.once('pa', f);
    client.emit('pa');
    client.on('pa', f);
    client.on('pb', f);
    client.on('pb', f);
    client.off('pb', f);
    client.on('pc', f);
    client.once('pc', f);
  });
  assert.deepEqual(
    ['pa', 'pb', 'pc'].map((e) => client.listenerCount(e)),
    [1, 1, 2],
  );
  assert.equal(load.listeners.size, 6);
  let core = 0;
  client.on('rec2', () => void core++);
  await unloadPlugin('local/listens');
  assert.equal(client.listenerCount('rec'), 0);
  assert.deepEqual(
    ['pa', 'pb', 'pc'].map((e) => client.listenerCount(e)),
    [0, 0, 0],
    'no dead listener left behind',
  );
  client.emit('rec2');
  assert.equal(core, 1);
});

test('a stop waits for a load of the same plugin in progress, and the other way round', async () => {
  const p = await plugin('queued', `export default () => ({ commands: [{ name: 'queued', description: 'x', run: async () => {} }] });\n`);
  const loading = loadLate(p, client);
  const stopping = unloadPlugin('local/queued'); // queued behind the load: it finds the plugin loaded
  assert.equal(await loading, null);
  assert.deepEqual(await stopping, { loaded: true });
  assert.ok(!commands.has('queued'));
});
