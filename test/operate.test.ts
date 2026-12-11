import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';
import type { Db } from '../src/db/index.js';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
const root = await mkdtemp(join(tmpdir(), 'bitbot-operate-'));
process.env.BITBOT_PLUGINS_DIR = root;
process.env.BITBOT_CONFIG_DIR = `${process.env.BITBOT_PLUGINS_DIR}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { enablePlugin, disablePlugin, enabledPaths, findPlugin, protectedIds, setProtected, setStopped, stoppedPlugins } = await import(
  '../src/repos.js'
);
const { loadPlugins, STOPPED } = await import('../src/loader.js');
const { disabledPlugins, plugins } = await import('../src/registry.js');
const { adminGroup } = await import('../src/admin.js');
const { rootGroup } = await import('../src/root.js');
const { setRoles } = await import('../src/roles.js');
const { guardCrashLoop } = await import('../src/crash-guard.js');
const { recordCrash } = await import('../src/crashes.js');
const { resolve, setSetting } = await import('../src/settings.js');
const { approveAndLoad } = await import('../src/approvals.js');
const { depsState } = await import('../src/deps.js');
const { setRestartForTests } = await import('../src/lifecycle.js');

// Restarts are recorded, not done: no exit, nothing touched in the source tree.
const restarts: string[] = [];
setRestartForTests((why) => void restarts.push(why));

const ROOT = '100000000000000001';
const ADMIN = '100000000000000002';
setRoles(`roles:\n  root:\n    users: ["${ROOT}"]\n  admin:\n    users: ["${ADMIN}"]\n`);

let db: Db;
before(async () => {
  db = openDb('sqlite::memory:');
  await migrate(db);
  setDb(db);
});
after(async () => {
  setDb(null);
  await db.destroy();
});

/** A local plugin folder with one command (its name) and, optionally, a setting `words`. */
async function plugin(name: string, extra: object = {}) {
  const dir = join(root, 'local', name);
  await mkdir(dir, { recursive: true });
  const config = { words: { type: 'string', description: 'x', default: '' } };
  await writeFile(join(dir, 'package.json'), JSON.stringify({ bitbot: { api: '0.6', fluxer: '3', id: name, config, ...extra } }));
  await writeFile(
    join(dir, 'index.ts'),
    `export default () => ({ commands: [{ name: '${name}', description: 'x', run: async () => {} }] });\n`,
  );
  return findPlugin(`local/${name}`);
}

const sub = (group: { subcommands?: { name: string; subcommands?: unknown[] }[] }, ...names: string[]) => {
  let c = group as { name: string; subcommands?: unknown[]; run?: (ctx: never) => unknown };
  for (const n of names) c = (c.subcommands as (typeof c)[]).find((s) => s.name === n)!;
  return c.run!;
};

/**
 * A command context for `user`. ✅ answers confirm prompts (reactions on a fake gateway). Replies are
 * collected in `replies`, prompt edits included.
 */
function ctxFor(user: string, options: Record<string, unknown>, beforeAnswer: () => Promise<unknown> = async () => {}) {
  const client = new EventEmitter() as unknown as Client;
  const replies: string[] = [];
  const say = (content: unknown) => replies.push(typeof content === 'string' ? content : JSON.stringify(content));
  const ctx = {
    user: { id: user, username: user === ROOT ? 'root' : 'admin' },
    client,
    prefix: '!',
    options,
    args: [] as string[],
    typing: async () => {},
    reply: async (content: unknown) => {
      say(content);
      return {
        id: 'prompt',
        react: async (emoji: string) => {
          if (emoji === '❌')
            setImmediate(async () => {
              await beforeAnswer();
              client.emit(Events.MessageReactionAdd, { messageId: 'prompt', userId: user, emoji: { name: '✅' } });
            });
        },
        edit: async ({ content }: { content: string }) => void say(content),
        removeAllReactions: async () => {},
      };
    },
  };
  return { ctx: ctx as never, replies };
}

const auditActions = async () =>
  (await db.selectFrom('audit_log').select(['action', 'target']).orderBy('at').execute()).map((r) => `${r.action} ${r.target}`);

test('stop: a plugin that isn’t loaded is marked stopped without a restart; startup leaves it out; start clears it', async () => {
  const folder = await plugin('beta');
  await enablePlugin(folder, 'root (1)');
  const { ctx, replies } = ctxFor(ADMIN, { plugin: 'beta' });
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies.pop()!, /it wasn't running\. It won't load until/);
  assert.equal((await stoppedPlugins()).get('local/beta')?.by, `admin (${ADMIN})`);
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies.pop()!, /already stopped/);

  // "After a restart": startup reads the flag and doesn't load it.
  await loadPlugins();
  assert.ok(!plugins.some((p) => p.path === 'local/beta'));
  assert.equal(disabledPlugins.find((d) => d.path === 'local/beta')?.reason, STOPPED);

  await sub(adminGroup, 'plugins', 'start')(ctx);
  assert.match(replies.pop()!, /Started `local\/beta`/);
  assert.ok(!(await stoppedPlugins()).has('local/beta'));
  assert.ok(plugins.some((p) => p.path === 'local/beta'));
});

test('start: refuses a plugin that isn’t enabled; loads an enabled one that isn’t loaded', async () => {
  const folder = await plugin('alpha');
  const { ctx, replies } = ctxFor(ADMIN, { plugin: 'alpha' });
  await sub(adminGroup, 'plugins', 'start')(ctx);
  assert.match(replies.pop()!, /isn't enabled; a bot root enables it/);

  await enablePlugin(folder, 'root (1)');
  await sub(adminGroup, 'plugins', 'start')(ctx);
  assert.match(replies.pop()!, /Started `local\/alpha`/);
  assert.ok(plugins.some((p) => p.path === 'local/alpha'));
  await sub(adminGroup, 'plugins', 'start')(ctx);
  assert.match(replies.pop()!, /already running/);
});

test('stop: a loaded plugin asks first, then is stopped in place (no restart); start loads it again', async () => {
  const folder = await plugin('gamma');
  await enablePlugin(folder, 'root (1)');
  const { ctx: start, replies: started } = ctxFor(ADMIN, { plugin: 'gamma' });
  await sub(adminGroup, 'plugins', 'start')(start);
  const { ctx, replies } = ctxFor(ADMIN, { plugin: 'gamma' });
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies[0]!, /Stop `local\/gamma` in every guild until it's started again\?/);
  assert.match(replies.at(-2)!, /waiting up to 30s/);
  assert.equal(replies.at(-1), 'Stopped `local/gamma`.');
  assert.ok((await stoppedPlugins()).has('local/gamma'));
  assert.ok(!plugins.some((p) => p.path === 'local/gamma'));
  assert.equal(disabledPlugins.find((d) => d.path === 'local/gamma')?.reason, STOPPED);
  assert.deepEqual(restarts, []);
  // Started again: its factory runs again on the module in memory (a local plugin is told about code changes).
  await sub(adminGroup, 'plugins', 'start')(start);
  assert.match(started.pop()!, /Started `local\/gamma`.*Code changes since the bot started need a restart/);
  assert.ok(plugins.some((p) => p.path === 'local/gamma'));
});

test('stop: root protecting the plugin while the prompt waits stops nothing', async () => {
  const folder = await plugin('iota');
  await enablePlugin(folder, 'root (1)');
  const { ctx: start } = ctxFor(ADMIN, { plugin: 'iota' });
  await sub(adminGroup, 'plugins', 'start')(start);
  const { ctx, replies } = ctxFor(ADMIN, { plugin: 'iota' }, () => setProtected('iota', 'root (1)'));
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies.at(-1)!, /Not stopped: `iota` is protected/);
  assert.ok(!(await stoppedPlugins()).has('local/iota'));
  assert.ok(!restarts.includes('plugin local/iota stopped'));
});

test('a typo after !admin plugins gets the usage, not the list', async () => {
  let usage = '';
  const { ctx } = ctxFor(ADMIN, {});
  Object.assign(ctx, { args: ['stpo', 'x'], usage: async (note: string) => void (usage = note) });
  await sub(adminGroup, 'plugins')(ctx);
  assert.match(usage, /admin plugins start\|stop <plugin>/);
});

test('disable clears stopped; enabling again starts fresh', async () => {
  const folder = await plugin('delta');
  await enablePlugin(folder, 'root (1)');
  assert.ok(await setStopped('local/delta', 'admin (2)'));
  assert.ok(await disablePlugin('local/delta'));
  await enablePlugin(folder, 'root (1)');
  assert.ok(!(await stoppedPlugins()).has('local/delta'));
  assert.ok(!(await setStopped('local/nothing', 'admin (2)')), "a plugin that isn't enabled can't be stopped");
});

test('root disable stops a running plugin in place (no restart) and forgets it; --force is accepted', async () => {
  const folder = await plugin('zeta');
  await enablePlugin(folder, 'root (1)');
  const { ctx: start } = ctxFor(ADMIN, { plugin: 'zeta' });
  await sub(adminGroup, 'plugins', 'start')(start);
  const { ctx, replies } = ctxFor(ROOT, { plugin: 'zeta', force: true });
  await sub(rootGroup, 'plugins', 'disable')(ctx);
  assert.match(replies[0]!, /Disable `local\/zeta`\? It stops in every guild at once \(\*\*--force\*\*\)/);
  assert.equal(replies.at(-1), 'Disabled `local/zeta`.');
  assert.ok(!plugins.some((p) => p.path === 'local/zeta'));
  assert.ok(!disabledPlugins.some((d) => d.path === 'local/zeta'));
  assert.ok(!(await enabledPaths()).has('local/zeta'));
  assert.ok(!restarts.some((r) => r.includes('zeta')));
});

test('start still waits for dependencies root hasn’t approved', async () => {
  const folder = await plugin('eps', {});
  const dir = join(root, 'local', 'eps');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ dependencies: { tiny: '^1' }, bitbot: { api: '0.6', fluxer: '3', id: 'eps' } }),
  );
  await writeFile(
    join(dir, 'package-lock.json'),
    JSON.stringify({
      name: 'eps',
      lockfileVersion: 3,
      packages: {
        '': { name: 'eps', dependencies: { tiny: '^1' } },
        'node_modules/tiny': { version: '1.0.2', resolved: 'https://registry.npmjs.org/tiny/-/tiny-1.0.2.tgz', integrity: 'sha512-AAAA' },
      },
    }),
  );
  await enablePlugin(await findPlugin('local/eps'), 'root (1)');
  await setStopped(folder.path, 'admin (2)');
  const { ctx, replies } = ctxFor(ADMIN, { plugin: 'eps' });
  await sub(adminGroup, 'plugins', 'start')(ctx);
  assert.match(replies.pop()!, /didn't load: waiting for bot root to approve its dependencies/);
  assert.ok(!plugins.some((p) => p.path === 'local/eps'));

  // Stopped while its approval prompt waits; a root's ✅ on that old prompt approves, but doesn't load it.
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies.pop()!, /it wasn't running\. It won't load until/);
  const deps = await depsState(await findPlugin('local/eps'));
  assert.equal(deps.state, 'approve');
  const failed = await approveAndLoad(
    await findPlugin('local/eps'),
    (deps as Extract<typeof deps, { info: unknown }>).info,
    { id: ROOT, username: 'root' },
    {} as Client,
  );
  assert.match(failed!.reason, /it's stopped: `.*admin plugins start local\/eps` loads it/);
  assert.ok(!plugins.some((p) => p.path === 'local/eps'));
});

test("protected: an admin can't start, stop or configure it; root can; it survives disable and enable", async () => {
  const folder = await plugin('zeta');
  await enablePlugin(folder, 'root (1)');
  const { ctx: protect, replies: rootReplies } = ctxFor(ROOT, { plugin: 'zeta' });
  await sub(rootGroup, 'plugins', 'protect')(protect);
  assert.match(rootReplies.pop()!, /Protected `zeta`/);
  await sub(rootGroup, 'plugins', 'protect')(protect);
  assert.match(rootReplies.pop()!, /already protected/);

  const { ctx, replies } = ctxFor(ADMIN, { plugin: 'zeta' });
  await sub(adminGroup, 'plugins', 'start')(ctx);
  assert.match(replies.pop()!, /`zeta` is protected: only bot root can start or stop it/);
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies.pop()!, /protected/);
  assert.ok(!plugins.some((p) => p.path === 'local/zeta'));

  // Root starts it, which declares its settings; an admin still can't change them.
  await sub(adminGroup, 'plugins', 'start')(protect);
  assert.match(rootReplies.pop()!, /Started `local\/zeta`/);
  const { ctx: set, replies: setReplies } = ctxFor(ADMIN, { scope: 'zeta', key: 'words', value: 'hi' });
  await sub(adminGroup, 'config', 'set')(set);
  assert.match(setReplies.pop()!, /Couldn't set it: `zeta` is protected: only bot root can change its settings/);
  const { ctx: unset, replies: unsetReplies } = ctxFor(ADMIN, {});
  (unset as { args: string[] }).args = ['zeta', 'words'];
  await sub(adminGroup, 'config', 'unset')(unset);
  assert.match(unsetReplies.pop()!, /protected/);
  const { ctx: rootSet, replies: rootSetReplies } = ctxFor(ROOT, { scope: 'zeta', key: 'words', value: 'hi' });
  await sub(adminGroup, 'config', 'set')(rootSet);
  assert.match(rootSetReplies.pop()!, /Set \*\*zeta.words\*\*/);
  assert.equal(resolve('zeta', 'words').value, 'hi');

  // Keyed by id: a disable and enable keep it.
  await disablePlugin('local/zeta');
  await enablePlugin(folder, 'root (1)');
  assert.ok((await protectedIds()).has('zeta'));

  await sub(rootGroup, 'plugins', 'unprotect')(protect);
  assert.match(rootReplies.pop()!, /Unprotected `zeta`/);
  await sub(rootGroup, 'plugins', 'unprotect')(protect);
  assert.match(rootReplies.pop()!, /isn't protected/);
  // An id with no folder can still be unprotected.
  await setProtected('gone', 'root (1)');
  const { ctx: gone, replies: goneReplies } = ctxFor(ROOT, { plugin: 'gone' });
  await sub(rootGroup, 'plugins', 'unprotect')(gone);
  assert.match(goneReplies.pop()!, /Unprotected `gone`/);
});

test('each action is audited and logged', async () => {
  const actions = await auditActions();
  for (const expected of [
    'plugin.start local/alpha',
    'plugin.stop local/beta',
    'plugin.stop local/gamma',
    'plugin.protect zeta',
    'plugin.unprotect zeta',
  ])
    assert.ok(actions.includes(expected), `${expected} in ${actions.join(', ')}`);
  const lines: string[] = [];
  const log = mock.method(console, 'log', (line: string) => void lines.push(line));
  try {
    const folder = await plugin('eta');
    await enablePlugin(folder, 'root (1)');
    const { ctx } = ctxFor(ADMIN, { plugin: 'eta' });
    await sub(adminGroup, 'plugins', 'stop')(ctx);
    await sub(adminGroup, 'plugins', 'start')(ctx);
  } finally {
    log.mock.restore();
  }
  assert.ok(lines.some((l) => /NOTICE .*Plugin local\/eta stopped by admin/.test(l)));
  assert.ok(lines.some((l) => /NOTICE .*Plugin local\/eta started by admin/.test(l)));
});

test('the crash guard disables a crashing plugin (root re-enables it), it doesn’t stop it', async () => {
  await db.insertInto('plugins_enabled').values({ path: 'local/bad', enabled_at: 'x', enabled_by: 't' }).execute();
  for (let i = 0; i < 3; i++) await recordCrash('local/bad', 'stack', Date.now() - 1000);
  await guardCrashLoop();
  assert.ok(!(await enabledPaths()).has('local/bad'));
  assert.ok(!(await stoppedPlugins()).has('local/bad'));
});

test('!admin plugins lists the enabled plugins with their state, then the available ones; protected ones are marked', async () => {
  await plugin('theta');
  await setProtected('theta', 'root (1)');
  const { ctx, replies } = ctxFor(ADMIN, {});
  await sub(adminGroup, 'plugins')(ctx);
  const embed = JSON.parse(replies.pop()!).embeds[0];
  const description = embed.description as string;
  assert.match(embed.title, /^Plugins: \d+ running · 1 stopped · 1 failed$/);
  // Sections in order, one line per plugin, named by id; the failed one says why.
  assert.match(description, /^\*\*Running\*\*\n(🟢 .*\n)*🟢 \*\*`beta`\*\*\n/);
  assert.match(
    description,
    /\n\n\*\*Stopped\*\*\n⚫ \*\*`eps`\*\* · by admin, <t:\d+:R>\n\n\*\*Failed\*\*\n🔴 \*\*`delta`\*\* · restart to load it\n\n/,
  );
  assert.match(description, /⚪ \*\*Ping\*\* · `ping`/);
  assert.match(description, /\n\n\*\*Available\*\* \(a bot root enables these\)\n(⚪ .*\n)*⚪ 🛡️ \*\*`theta`\*\*/);

  // brief: the available ones on one line.
  await setSetting('core', 'plugins_list', 'brief', 'root (1)');
  await sub(adminGroup, 'plugins')(ctx);
  const brief = JSON.parse(replies.pop()!).embeds[0].description as string;
  assert.match(brief, /\*\*Available\*\* \(a bot root enables these\): ((🛡️ )?`[^`]+`, )*🛡️ `theta`/);
  assert.ok(!brief.includes('⚪'));
  await setSetting('core', 'plugins_list', 'full', 'root (1)');

  // The settings overview and scope view mark it too (it's loaded once root starts it).
  await enablePlugin(await findPlugin('local/theta'), 'root (1)');
  const { ctx: start } = ctxFor(ROOT, { plugin: 'theta' });
  await sub(adminGroup, 'plugins', 'start')(start);
  const { ctx: overview, replies: o } = ctxFor(ADMIN, {});
  await sub(adminGroup, 'config')(overview);
  assert.match(o.pop()!, /🛡️ \*\*theta\*\*/);
  const { ctx: scope, replies: sc } = ctxFor(ADMIN, {});
  (scope as { args: string[] }).args = ['theta'];
  await sub(adminGroup, 'config')(scope);
  assert.match(sc.pop()!, /Protected: only bot root can change these/);
});

test('root stopping a protected plugin is told it is protected', async () => {
  const folder = await plugin('kappa');
  await enablePlugin(folder, 'root (1)');
  await setProtected('kappa', 'root (1)');
  const { ctx: start } = ctxFor(ROOT, { plugin: 'kappa' });
  await sub(adminGroup, 'plugins', 'start')(start);
  const { ctx, replies } = ctxFor(ROOT, { plugin: 'kappa' });
  await sub(adminGroup, 'plugins', 'stop')(ctx);
  assert.match(replies[0]!, /⚠️ 🛡️ \*\*`kappa` is protected\.\*\* Once it's stopped, \*\*only bot root can start it again\*\*/);
  assert.ok((await stoppedPlugins()).has('local/kappa'));
});

test('stop, disable and remove parse with and without --force (through the option parser)', async () => {
  const { parseOptions, resolveOptions } = await import('../src/options.js');
  const find = (group: typeof adminGroup, ...names: string[]) => {
    let c = group;
    for (const n of names) c = c.subcommands!.find((s) => s.name === n)!;
    return c;
  };
  for (const [command, arg] of [
    [find(adminGroup, 'plugins', 'stop'), 'whoami'],
    [find(rootGroup, 'plugins', 'disable'), 'whoami'],
    [find(rootGroup, 'plugins', 'remove'), 'some-repo'],
  ] as const) {
    const plain = parseOptions(command.options!, arg);
    assert.ok(plain.ok, `${command.name}: ${JSON.stringify(plain)}`);
    const values = await resolveOptions(command.options!, plain.raw, {} as never);
    assert.ok(values.ok && values.values.force === undefined, `${command.name}: ${JSON.stringify(values)}`);
    const forced = parseOptions(command.options!, `${arg} --force`);
    assert.ok(forced.ok && forced.raw.get('force') === true, `${command.name} --force: ${JSON.stringify(forced)}`);
    const forcedValues = await resolveOptions(command.options!, forced.raw, {} as never);
    assert.ok(forcedValues.ok && forcedValues.values.force === true);
  }
});
