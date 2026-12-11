import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Client } from '@fluxerjs/core';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
const root = await mkdtemp(join(tmpdir(), 'bitbot-loader-'));
process.env.BITBOT_PLUGINS_DIR = root;
process.env.BITBOT_CONFIG_DIR = `${process.env.BITBOT_PLUGINS_DIR}/config`; // never the checkout's config/
const { loadLate, startPlugins, stopPlugins, timeouts } = await import('../src/loader.js');
const { parseMeta } = await import('../src/plugin-meta.js');
const { pluginFromStack } = await import('../src/guard.js');
const { scopes } = await import('../src/settings.js');
const { setDebug } = await import('../src/logger.js');
const { disabledPlugins, plugins, resolveCommand } = await import('../src/registry.js');

const { migrate, openDb, setDb } = await import('../src/db/index.js');

// loadLate reads the stopped marks (an empty allowlist here).
const db = openDb('sqlite::memory:');
before(async () => {
  await migrate(db);
  setDb(db);
});
after(async () => {
  setDb(null);
  await db.destroy();
});

const client = {} as Client;
/** A local plugin providing `command`; its setup counts its runs in globalThis. */
async function plugin(name: string, command: string, source?: string, bitbot: object = {}) {
  const dir = join(root, 'local', name);
  await mkdir(dir, { recursive: true });
  const pkg = JSON.stringify({ bitbot: { api: '0.4', fluxer: '3', id: name, ...bitbot } });
  await writeFile(join(dir, 'package.json'), pkg);
  await writeFile(
    join(dir, 'index.ts'),
    source ??
      `export default () => ({ commands: [{ name: '${command}', description: 'x', run: async () => {} }], setup: () => { (globalThis as any).setups = ((globalThis as any).setups ?? 0) + 1; } });\n`,
  );
  const parsed = parseMeta(pkg);
  assert.ok(parsed && 'meta' in parsed);
  return { path: `local/${name}`, dir, source: 'local' as const, meta: parsed.meta, id: name, title: name };
}

test('late loading: loads and sets up once; a clash is refused and recorded', async () => {
  const a = await plugin('roller', 'roll');
  const b = await plugin('roller2', 'roll');
  assert.equal(await loadLate(a, client), null);
  assert.ok(plugins.some((p) => p.path === 'local/roller'));
  assert.equal((globalThis as any).setups, 1);
  await startPlugins(client); // startup's setup loop doesn't run it again
  assert.equal((globalThis as any).setups, 1);

  const refused = await loadLate(b, client);
  assert.ok(refused?.refused);
  assert.match(refused.reason, /roll/);
  assert.equal(disabledPlugins.find((d) => d.path === 'local/roller2')?.reason, refused.reason, 'list shows the real reason');
});

test("plugin aliases: answered at any depth, and another plugin can't claim one", async () => {
  const dice = await plugin(
    'dice',
    'dice',
    `export default () => ({ commands: [{ name: 'dice', aliases: ['d'], description: 'x', run: async () => {}, subcommands: [{ name: 'roll', aliases: ['r'], description: 'x', run: async () => {} }] }] });\n`,
  );
  assert.equal(await loadLate(dice, client), null);
  assert.equal(resolveCommand('d', [])?.command.name, 'dice');
  const sub = resolveCommand('D', ['R', '2d6']);
  assert.equal(sub?.command.name, 'dice roll');
  assert.deepEqual(sub?.args, ['2d6']);
  const thief = await plugin('thief', 'd');
  const refused = await loadLate(thief, client);
  assert.ok(refused?.refused);
  assert.match(refused.reason, /`.*d` already exists/);
});

test("a plugin that fails to load doesn't keep a settings scope (!admin config lists loaded plugins only)", async () => {
  const config = { config: { k: { type: 'string', description: 'x' } } };
  const broken = await plugin('broken', 'x', `throw new Error('nope');\n`, config);
  assert.match((await loadLate(broken, client))!.reason, /failed to load: nope/);
  const clashing = await plugin('clashing', 'roll', undefined, config);
  assert.ok((await loadLate(clashing, client))?.refused);
  assert.ok(!scopes().includes('broken') && !scopes().includes('clashing'));
});

test("the bot keeps its own copy of a plugin's commands: the plugin's objects are untouched, and it can't claim another origin", async () => {
  const src = `const commands = [{ name: 'own', description: 'x', subcommands: [{ name: 'sub', origin: 'local/someone-else', requiredRoles: [], description: 'x', run: async () => {} }] }];
(globalThis as any).ownCommands = commands;
export default () => ({ commands });\n`;
  const own = await plugin('own', 'own', src, { cooldown: 7 });
  assert.equal(await loadLate(own, client), null);
  const written = (globalThis as any).ownCommands;
  assert.equal(written[0].origin, undefined);
  assert.equal(written[0].cooldown, undefined, "the plugin's default cooldown is applied to the bot's copy");
  const sub = resolveCommand('own', ['sub'])!.command;
  assert.equal(sub.origin, 'local/own');
  assert.deepEqual(sub.cooldown, { seconds: 7, per: 'user' });
});

test('late loading: two loads of one plugin at once share one load', async () => {
  const c = await plugin('coin', 'flip');
  const [x, y] = await Promise.all([loadLate(c, client), loadLate(c, client)]);
  assert.equal(x, null);
  assert.equal(y, null);
  assert.equal(plugins.filter((p) => p.path === 'local/coin').length, 1);
});

test('timeouts: a slow load is refused (until restart), a slow setup is not waited for; late failures are logged', async () => {
  const saved = { ...timeouts };
  timeouts.load = 100;
  const original = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
  const lateFail = (what: string) => `new Promise((_, reject) => setTimeout(() => reject(new Error('${what} failed late')), 200))`;
  try {
    const slow = await plugin(
      'slowload',
      'slowload',
      `export default (bot: any) => { (globalThis as any).slowSignal = bot.signal; return ${lateFail('factory')}; };\n`,
    );
    const failed = await loadLate(slow, client);
    assert.match(failed?.reason ?? '', /took too long to load/);
    // Its code may still be running: bot.signal tells it to stop.
    assert.equal((globalThis as any).slowSignal.aborted, true);
    assert.equal(disabledPlugins.find((d) => d.path === 'local/slowload')?.reason, failed?.reason);
    assert.ok(!plugins.some((p) => p.path === 'local/slowload'));
    // Enabling it again would run its factory a second time: refused until a restart.
    assert.match((await loadLate(slow, client))?.reason ?? '', /took too long to load earlier; restart the bot to load it/);

    const hang = await plugin('slowsetup', 'slowsetup', `export default () => ({ commands: [], setup: () => ${lateFail('setup')} });\n`);
    const started = Date.now();
    assert.equal(await loadLate(hang, client), null);
    assert.ok(Date.now() - started < 2000);
    assert.ok(plugins.some((p) => p.path === 'local/slowsetup'));

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(
      errors.some((e) => e.includes('[local/slowload] Loading failed after the bot stopped waiting')),
      errors.join('\n'),
    );
    assert.ok(
      errors.some((e) => e.includes('[local/slowsetup] Setup failed after the bot stopped waiting')),
      errors.join('\n'),
    );
  } finally {
    Object.assign(timeouts, saved);
    console.error = original;
  }
});

test('a symlinked plugin folder is matched by its real path too', async () => {
  const real = join(root, 'elsewhere', 'linked');
  await mkdir(real, { recursive: true });
  const pkg = JSON.stringify({ bitbot: { api: '0.4', fluxer: '3', id: 'linked' } });
  await writeFile(join(real, 'package.json'), pkg);
  await writeFile(join(real, 'index.ts'), 'export default () => ({ commands: [] });\n');
  await symlink(real, join(root, 'local', 'linked'));
  const parsed = parseMeta(pkg);
  assert.ok(parsed && 'meta' in parsed);
  const folder = {
    path: 'local/linked',
    dir: join(root, 'local', 'linked'),
    source: 'local' as const,
    meta: parsed.meta,
    id: 'linked',
    title: 'linked',
  };
  assert.equal(await loadLate(folder, client), null);
  const frame = `Error: x\n    at boom (${await realpath(real)}/index.ts:1:1)`;
  assert.equal(pluginFromStack(frame), 'local/linked');
});

test('setup gets the client only (config, store and log are on bot)', async () => {
  const p = await plugin(
    'setupctx',
    'setupctx',
    `export default () => ({ commands: [], setup: (ctx: any) => { (globalThis as any).setupKeys = Object.keys(ctx); } });\n`,
  );
  assert.equal(await loadLate(p, client), null);
  assert.deepEqual((globalThis as any).setupKeys, ['client']);
});

test('fluxer.js: a plugin outside its declared range is refused before its code runs; DEBUG loads it with a warning', async () => {
  const src = (name: string) =>
    `(globalThis as any).ran = [...((globalThis as any).ran ?? []), '${name}'];\nexport default () => ({ commands: [] });\n`;
  const future = await plugin('future', 'future', src('future'), { fluxer: '99' });
  const refused = await loadLate(future, client);
  assert.match(refused?.reason ?? '', /built for fluxer\.js `99`, this bot has fluxer\.js \d/);
  assert.match(refused?.reason ?? '', /set BITBOT_DEBUG=true to load it anyway/);
  const undeclared = await plugin('nofluxer', 'nofluxer', src('nofluxer'), { fluxer: undefined });
  assert.match((await loadLate(undeclared, client))?.reason ?? '', /doesn't declare the fluxer\.js versions/);
  assert.equal((globalThis as any).ran, undefined, 'no code ran');

  const original = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(' '));
  setDebug(true);
  try {
    const debugged = await plugin('future2', 'future2', src('future2'), { fluxer: '99' });
    assert.equal(await loadLate(debugged, client), null);
    assert.ok(
      warnings.some((w) => w.includes('Loading anyway (DEBUG mode): built for fluxer.js `99`')),
      warnings.join('\n'),
    );
  } finally {
    setDebug(null);
    console.warn = original;
  }
});

test("a plugin that isn't loaded has its signal aborted (a clash, a throwing factory); loading again aborts the old one", async () => {
  const grab = (key: string, body: string) => `export default (bot: any) => { (globalThis as any).${key} = bot.signal; ${body} };\n`;
  const clash = await plugin(
    'sigclash',
    'x',
    grab('clashSignal', `return { commands: [{ name: 'roll', description: 'x', run: async () => {} }] };`),
  );
  assert.ok((await loadLate(clash, client))?.refused);
  assert.equal((globalThis as any).clashSignal.aborted, true);

  const thrower = await plugin('sigthrow', 'x', grab('throwSignal', `throw new Error('nope');`));
  assert.ok(await loadLate(thrower, client));
  assert.equal((globalThis as any).throwSignal.aborted, true);

  const { newPluginSignal } = await import('../src/guard.js');
  const first = newPluginSignal('local/sigagain');
  const second = newPluginSignal('local/sigagain');
  assert.equal(first.aborted, true);
  assert.equal(second.aborted, false);
});

test('a plugin whose command options are declared wrong is refused, with the mistake', async () => {
  const bad = await plugin(
    'badopts',
    'x',
    `export default () => ({ commands: [{ name: 'badopts', description: 'x', options: [{ name: 'n', type: 'int', default: 'ten' }], run: async () => {} }] });\n`,
  );
  const refused = await loadLate(bad, client);
  assert.match(refused?.reason ?? '', /options are declared wrong: "badopts": option "n": "default" must be a int/);
  assert.ok(!plugins.some((p) => p.path === 'local/badopts'));
});

test('stops run at once, each capped', async () => {
  const saved = { ...timeouts };
  timeouts.stop = 300;
  const original = console.error;
  console.error = () => {};
  try {
    for (const n of [1, 2, 3]) {
      const p = await plugin(
        `stopper${n}`,
        `stopper${n}`,
        `export default (bot: any) => ({ commands: [], stop: () => { ((globalThis as any).abortedAtStop ??= []).push(bot.signal.aborted); return new Promise((r) => { if (${n} !== 3) setTimeout(r, 200); }); } });\n`,
      );
      assert.equal(await loadLate(p, client), null);
    }
    const started = Date.now();
    await stopPlugins();
    const took = Date.now() - started;
    assert.ok(took < 600, `three stops (200 ms, 200 ms, hung) took ${took} ms`);
    // bot.signal aborts before the stop hooks run.
    assert.deepEqual((globalThis as any).abortedAtStop, [true, true, true]);
  } finally {
    Object.assign(timeouts, saved);
    console.error = original;
  }
});
