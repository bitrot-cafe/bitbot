import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';
import type { Db } from '../src/db/index.js';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
const root = await mkdtemp(join(tmpdir(), 'bitbot-ids-'));
process.env.BITBOT_PLUGINS_DIR = root;
process.env.BITBOT_CONFIG_DIR = `${root}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const repos = await import('../src/repos.js');
const { enablePlugin, findPlugin, findPluginFolders, pluginIds, protectedIds, setPluginId, setProtected } = repos;
const { plugins } = await import('../src/registry.js');
const { rootGroup } = await import('../src/root.js');
const { describeSettingsChanges } = await import('../src/root.js');
const { setRoles } = await import('../src/roles.js');
const { scopes, setSetting } = await import('../src/settings.js');
const { createStore } = await import('../src/store.js');
const { parseMeta } = await import('../src/plugin-meta.js');

const ROOT = '100000000000000001';
setRoles(`roles:\n  root:\n    users: ["${ROOT}"]\n`);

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

const g = globalThis as any;
/** A local plugin declaring `id`, with command `command`; its factory records bot.id under globalThis.ids[name]. */
async function plugin(name: string, id: string, command = name, config: object = {}) {
  const dir = join(root, 'local', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', bitbot: { api: '0.6', fluxer: '3', id, config } }));
  await writeFile(
    join(dir, 'index.ts'),
    `export default (bot) => { ((globalThis as any).ids ??= {})['${name}'] = bot.id; return { commands: [{ name: '${command}', description: 'x', run: async () => {} }] }; };\n`,
  );
  return `local/${name}`;
}

const sub = (...names: string[]) => {
  let c = rootGroup as { name: string; subcommands?: unknown[]; run?: (ctx: never) => unknown };
  for (const n of names) c = (c.subcommands as (typeof c)[]).find((s) => s.name === n)!;
  return c.run!;
};

/** A root's command context: ✅ answers every prompt. Replies and prompt edits are collected. */
function ctxFor(options: Record<string, unknown>) {
  const client = new EventEmitter() as unknown as Client;
  const replies: string[] = [];
  const say = (content: unknown) => replies.push(typeof content === 'string' ? content : JSON.stringify(content));
  const ctx = {
    user: { id: ROOT, username: 'root' },
    client,
    prefix: '!',
    options,
    args: [] as string[],
    typing: async () => {},
    usage: async (note?: string) => say(`usage ${note ?? ''}`),
    reply: async (content: unknown) => {
      say(content);
      return {
        id: 'prompt',
        react: async (emoji: string) => {
          if (emoji === '❌')
            setImmediate(() => client.emit(Events.MessageReactionAdd, { messageId: 'prompt', userId: ROOT, emoji: { name: '✅' } }));
        },
        edit: async ({ content }: { content: string }) => void say(content),
        removeAllReactions: async () => {},
      };
    },
  };
  return { ctx: ctx as never, replies };
}
const run = async (names: string[], options: Record<string, unknown>) => {
  const { ctx, replies } = ctxFor(options);
  await sub('plugins', ...names)(ctx);
  return replies;
};

test('the scan applies a custom id: meta.id and folder.id are the id in use, declaredId keeps the other; lookups follow', async () => {
  const path = await plugin('scanned', 'scan');
  await setPluginId(path, 'scanned-id', 'root (1)');
  const folder = (await findPluginFolders()).find((f) => f.path === path)!;
  assert.equal(folder.id, 'scanned-id');
  assert.equal(folder.meta?.id, 'scanned-id');
  assert.equal(folder.meta?.declaredId, 'scan');
  assert.equal((await findPlugin('scanned-id')).path, path);
  assert.equal((await findPlugin('scan')).path, path, 'the declared id still finds it when unambiguous');
  assert.equal(repos.idLabel(folder), '`scanned-id` (declares `scan`)');
  await setPluginId(path, null, 'root (1)');
  assert.equal((await findPluginFolders()).find((f) => f.path === path)!.meta?.declaredId, undefined);
});

test('two plugins declaring one id: the second is refused with a pointer to --id; with --id both load, apart', async () => {
  const a = await plugin('twin-a', 'twin', 'twina');
  const b = await plugin('twin-b', 'twin', 'twinb');
  assert.match((await run(['enable'], { plugin: a })).at(-1)!, /Enabled and loaded `local\/twin-a`/);
  assert.match((await run(['enable'], { plugin: b })).at(-1)!, /its id `twin` is already used by `local\/twin-a`.*--id <new-id>/);
  const replies = await run(['enable'], { plugin: b, id: 'twin-two' });
  assert.match(replies[0]!, /Id: `twin-two` \(it declares `twin`\)/);
  assert.match(replies[0]!, /Under `twin-two` it finds: nothing\./);
  assert.match(replies.at(-1)!, /Enabled and loaded `local\/twin-b`/);
  assert.equal(g.ids['twin-a'], 'twin');
  assert.equal(g.ids['twin-b'], 'twin-two', 'bot.id is the id in use');
  assert.ok(plugins.some((p) => p.path === b && p.meta.id === 'twin-two'));
  await createStore('twin-two').set('k', 'b');
  assert.equal(await createStore('twin').get('k'), undefined, 'separate store namespaces');
});

test('changing the id of a loaded plugin: listed, two prompts, reloaded under it without a restart; nothing moved; protection follows; old scope forgotten', async () => {
  const path = await plugin('mover', 'mover', 'mover', { greeting: { type: 'string', description: 'x' } });
  assert.match((await run(['enable'], { plugin: path })).at(-1)!, /Enabled and loaded/);
  await setSetting('mover', 'greeting', 'hi', 'root (1)');
  await createStore('mover').guild('5').set('k', 1);
  await setProtected('mover', 'root (1)');
  await createStore('moved').set('old', true); // something already under the new id
  const replies = await run(['id'], { plugin: path, id: 'moved' });
  const [first, second] = replies;
  assert.match(first!, /from `mover` to `moved`/);
  assert.match(first!, /Under `mover` it leaves: 1 setting\(s\), 1 stored entry \(1 guild\(s\), 0 user\(s\)\)/);
  assert.match(first!, /Under `moved` it finds: 1 stored entry/);
  assert.match(first!, /This plugin will read and change that data/);
  assert.match(first!, /`mover` is protected: `moved` gets protected too/);
  assert.match(second!, /^Sure\? `local\/mover` runs under `moved`/);
  assert.match(replies.at(-1)!, /now runs under `moved`\. It was stopped and loaded again under it\./);
  assert.equal(g.ids.mover, 'moved');
  assert.equal((await pluginIds()).get(path), 'moved');
  assert.ok((await protectedIds()).has('moved'));
  assert.ok(!scopes().includes('mover'), 'the old scope is gone from admin config');
  assert.equal(await createStore('mover').guild('5').get('k'), 1, 'nothing moved');
  const audit = await db.selectFrom('audit_log').select(['action', 'details']).where('action', '=', 'plugin.id').execute();
  assert.deepEqual(JSON.parse(audit.at(-1)!.details!), { from: 'mover', to: 'moved' });

  // Back with --declared: the row goes, the old data is its own again.
  assert.match((await run(['id'], { plugin: path, declared: true })).at(-1)!, /now runs under `mover`/);
  assert.equal((await pluginIds()).get(path), undefined);
  assert.equal(g.ids.mover, 'mover');
});

test('the change prompt warns about missing required settings and an existing config file under the new id', async () => {
  const path = await plugin('needy', 'needy', 'needy', { token: { type: 'string', description: 'x', secret: true, required: true } });
  await mkdir(join(root, 'config'), { recursive: true });
  await writeFile(join(root, 'config', 'needy.yaml'), 'token: "abc"\n');
  assert.match((await run(['enable'], { plugin: path })).at(-1)!, /Enabled and loaded/);
  const fresh = await run(['id'], { plugin: path, id: 'needy-two' });
  assert.match(fresh[0]!, /Under `needy-two` it lacks settings: it stops now and won't start until they're set\./);
  assert.match(fresh[0]!, /A new `config\/needy-two.yaml` is generated/);
  assert.match(fresh.at(-1)!, /didn't load under the new id/);
  // Back, then to an id whose config file exists: it says the values will be read.
  await run(['id'], { plugin: path, declared: true });
  await writeFile(join(root, 'config', 'needy-three.yaml'), 'token: "xyz"\n');
  // enable --id names it too: another plugin enabled under an id whose config file exists.
  const reader = await plugin('reader', 'reader');
  const enabling = await run(['enable'], { plugin: reader, id: 'needy-three' });
  assert.match(enabling[0]!, /`config\/needy-three.yaml` exists: \*\*this plugin will read the values in it\*\*/);
  await run(['disable'], { plugin: reader });
  await setPluginId(reader, null, 'root (1)');
  const existing = await run(['id'], { plugin: path, id: 'needy-three' });
  assert.match(existing[0]!, /`config\/needy-three.yaml` exists: \*\*this plugin will read the values in it\*\*/);
  assert.doesNotMatch(existing[0]!, /lacks settings/);
});

test('refused: a bad or reserved id, another plugin’s id, and one held by a plugin not on disk (freed with --declared)', async () => {
  const path = await plugin('refuser', 'refuser');
  const other = await plugin('other', 'other');
  await enablePlugin(await findPlugin(other), 'root (1)');
  assert.match((await run(['id'], { plugin: path, id: 'Bad Id' }))[0]!, /isn't a valid id/);
  assert.match((await run(['id'], { plugin: path, id: 'core' }))[0]!, /`core` is reserved/);
  assert.match((await run(['id'], { plugin: path, id: 'other' }))[0]!, /`other` is the id of `local\/other`/);
  await setPluginId('local/gone', 'ghost', 'root (1)');
  assert.match((await run(['id'], { plugin: path, id: 'ghost' }))[0]!, /`ghost` is reserved for `local\/gone` \(not on disk/);
  assert.match((await run(['id'], { plugin: 'local/gone' }))[0]!, /isn't on disk.*--declared/);
  assert.match((await run(['id'], { plugin: 'local/gone', declared: true }))[0]!, /Freed the id `ghost`/);
  assert.equal(await repos.idHolder('ghost'), undefined);
});

test('a custom id survives disable and re-enable; the enable prompt says it applies', async () => {
  const path = await plugin('keeper', 'keeper');
  assert.match((await run(['enable'], { plugin: path, id: 'kept' })).at(-1)!, /Enabled and loaded/);
  await run(['disable'], { plugin: path });
  assert.equal((await pluginIds()).get(path), 'kept');
  const replies = await run(['enable'], { plugin: path });
  assert.match(replies[0]!, /Id in use: `kept` \(declares `keeper`\), set earlier/);
  assert.ok(plugins.some((p) => p.path === path && p.meta.id === 'kept'));
});

test('enable --id refused by a command clash leaves no id behind', async () => {
  await plugin('clash-a', 'clash-a', 'samecmd');
  const b = await plugin('clash-b', 'clash-b', 'samecmd');
  await run(['enable'], { plugin: 'local/clash-a' });
  assert.match((await run(['enable'], { plugin: b, id: 'clash-new' })).at(-1)!, /Not enabled/);
  assert.equal((await pluginIds()).get(b), undefined);
});

test('the update prompt flags a plugin whose declared id changes', async () => {
  const metaOf = (id: string) => {
    const parsed = parseMeta(JSON.stringify({ version: '1.0.0', bitbot: { api: '0.6', fluxer: '3', id } }));
    assert.ok(parsed && 'meta' in parsed);
    return parsed.meta;
  };
  const pending = [
    {
      name: 'r',
      from: 'a',
      to: 'b',
      count: 1,
      commits: [],
      depsChanged: false,
      plugins: [{ path: 'r/p', meta: metaOf('newname') }],
      before: [{ path: 'r/p', meta: metaOf('oldname') }],
    },
  ];
  const { full, short } = await describeSettingsChanges(pending, new Set(), '!');
  assert.match(full, /`r\/p` changes its id from `oldname` to `newname`.*after updating.*`!root plugins id r\/p oldname`/);
  assert.match(short, /changes its id/);
});

test('the scan fails, rather than fall back to declared ids, when the custom ids can’t be read', async () => {
  const bare = openDb('sqlite::memory:'); // no migrations: no plugin_ids table
  setDb(bare);
  try {
    await assert.rejects(findPluginFolders());
  } finally {
    setDb(db);
    await bare.destroy();
  }
  await access(root); // (the folder is still there; only the read failed)
});
