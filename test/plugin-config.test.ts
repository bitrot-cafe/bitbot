import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import type { Client } from '@fluxerjs/core';
import type { Db } from '../src/db/index.js';

// See repos.test.ts: folders first, then dynamic imports.
const root = await mkdtemp(join(tmpdir(), 'bitbot-plugin-config-'));
const configDir = join(root, 'config');
process.env.BITBOT_PLUGINS_DIR = root;
process.env.BITBOT_CONFIG_DIR = configDir;
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { ensureConfigFile, readConfigFile, template } = await import('../src/plugin-config.js');
const { parseMeta } = await import('../src/plugin-meta.js');
const { awaitingApproval, loadLate } = await import('../src/loader.js');
const { describeSettingsChanges } = await import('../src/root.js');
const { plugins } = await import('../src/registry.js');
const { defineSettings, resolve, scopes, setSetting, unsetSetting } = await import('../src/settings.js');
const { findPlugin } = await import('../src/repos.js');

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

const client = {} as Client;
const metaOf = (bitbot: object, extra: object = {}) => {
  const parsed = parseMeta(JSON.stringify({ version: '1.2.0', ...extra, bitbot: { api: '0.6', fluxer: '3', ...bitbot } }));
  assert.ok(parsed && 'meta' in parsed, JSON.stringify(parsed));
  return parsed.meta;
};
const problemOf = (bitbot: object) => {
  const parsed = parseMeta(JSON.stringify({ bitbot: { api: '0.6', fluxer: '3', id: 'x', ...bitbot } }));
  assert.ok(parsed && 'problem' in parsed);
  return parsed.problem;
};

const NOWPLAYING = {
  id: 'nowplaying',
  title: 'Now Playing',
  config: {
    yt_api_key: { type: 'string', description: 'YouTube API key for pulling video data.', required: true, secret: true },
    lastfm_api_key: { type: 'string', description: 'Last.fm API key for artist/album/song information.', secret: true },
    listenbrainz_api_key: { type: 'string', description: 'ListenBrainz API key, an alternative to Last.fm.', secret: true },
    optional_api_key: { type: 'string', description: 'Another API key I guess.', secret: true },
  },
  requireOneOf: [['lastfm_api_key', 'listenbrainz_api_key']],
};
const QUOTES = { id: 'quotes', title: 'Quotes', config: { channel: { type: 'id', description: 'channel quotes are posted to.' } } };

/** A local plugin folder (one command, named after it). */
async function plugin(id: string, bitbot: object) {
  const dir = join(root, 'local', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', bitbot: { api: '0.6', fluxer: '3', id, ...bitbot } }));
  await writeFile(
    join(dir, 'index.ts'),
    `export default () => ({ commands: [{ name: '${id}', description: 'x', run: async () => {} }] });\n`,
  );
  return findPlugin(`local/${id}`);
}

test('package.json: requireOneOf must name declared settings; required and secret settings can’t be perGuild', () => {
  assert.match(problemOf({ config: { a: { type: 'string', description: 'x' } }, requireOneOf: [['a', 'b']] }), /requireOneOf.*b/);
  assert.match(problemOf({ config: { a: { type: 'string', description: 'x' } }, requireOneOf: [['a']] }), /at least two/);
  assert.match(
    problemOf({ config: { a: { type: 'id', description: 'x', required: true, perGuild: true } } }),
    /required setting can't be perGuild/,
  );
  assert.match(
    problemOf({ config: { a: { type: 'string', description: 'x', secret: true, perGuild: true } } }),
    /secret setting can't be perGuild/,
  );
});

test('the template: secrets (required, one of, optional) and the header', () => {
  assert.equal(
    template(metaOf(NOWPLAYING), '!'),
    `# Now Playing (nowplaying) v1.2.0: settings that can't be set or seen from chat.
# Fill these in, then: !admin plugins start nowplaying   (or restart the bot)
# Required: yt_api_key, and at least one of lastfm_api_key / listenbrainz_api_key.

# REQUIRED: YouTube API key for pulling video data.
yt_api_key: ""

# ONE OF lastfm_api_key / listenbrainz_api_key is required (both may be set).
# Last.fm API key for artist/album/song information.
lastfm_api_key: ""
# ListenBrainz API key, an alternative to Last.fm.
listenbrainz_api_key: ""

# Optional: Another API key I guess.
# optional_api_key: ""
`,
  );
});

test('the template without secrets: everything commented out, with how it’s normally set', () => {
  assert.equal(
    template(metaOf(QUOTES, { version: '0.3.0' }), '!'),
    `# Quotes (quotes) v0.3.0
# A value set here is enforced: it can't be changed from chat.
# Leave a line commented out to manage that setting with !admin config.

# Optional: channel quotes are posted to. Normally: !admin config set quotes channel <value>
# channel: ""
`,
  );
});

test('generation: only for a plugin with settings; mode 600 in a 700 folder; never overwritten; .example.yaml when it differs', async () => {
  await ensureConfigFile(metaOf({ id: 'bare' }));
  await assert.rejects(stat(join(configDir, 'bare.yaml')));

  const meta = metaOf(QUOTES);
  assert.deepEqual(await ensureConfigFile(meta), { unwritable: null, warning: null, example: false });
  const file = join(configDir, 'quotes.yaml');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(configDir)).mode & 0o777, 0o700);
  assert.equal(await readFile(file, 'utf8'), template(meta));
  // Unchanged template: no example.
  await ensureConfigFile(meta);
  await assert.rejects(stat(join(configDir, 'quotes.example.yaml')));

  // Filled in by the owner: kept as is; the template goes next to it, once.
  await writeFile(file, 'channel: "123456789012345678"\n');
  assert.equal((await ensureConfigFile(meta)).example, true);
  assert.equal(await readFile(file, 'utf8'), 'channel: "123456789012345678"\n');
  const example = join(configDir, 'quotes.example.yaml');
  assert.equal(await readFile(example, 'utf8'), template(meta));
  const written = (await stat(example)).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await ensureConfigFile(meta)).example, false);
  assert.equal((await stat(example)).mtimeMs, written, 'left alone when it already matches');
  // A new plugin version (its template changed): the example follows.
  const v2 = metaOf(QUOTES, { version: '0.4.0' });
  assert.equal((await ensureConfigFile(v2)).example, true);
  assert.equal(await readFile(example, 'utf8'), template(v2));
  assert.equal(await readFile(file, 'utf8'), 'channel: "123456789012345678"\n');
});

test('reading: a fresh or all-commented file pins nothing; every value read as text, then parsed by type', async () => {
  const meta = metaOf({
    id: 'reader',
    title: 'Reader',
    config: {
      guild_id: { type: 'id', description: 'x' },
      live: { type: 'boolean', description: 'x' },
      count: { type: 'number', description: 'x' },
      name: { type: 'string', description: 'x' },
    },
  });
  await ensureConfigFile(meta);
  assert.deepEqual(await readConfigFile(meta), { values: new Map(), problems: [], warnings: [] });
  await writeFile(join(configDir, 'reader.yaml'), '# only\n#   comments\n');
  assert.deepEqual((await readConfigFile(meta)).values, new Map());

  await writeFile(join(configDir, 'reader.yaml'), 'guild_id: 1562114954234953728\nlive: yes\ncount: 12345\nname: ""\n');
  const read = await readConfigFile(meta);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(
    read.values,
    new Map<string, unknown>([
      ['guild_id', '1562114954234953728'],
      ['live', true],
      ['count', 12345],
    ]),
  );
});

test('reading: invalid values, unknown keys, lists and malformed YAML; a secret never appears in the error', async () => {
  const meta = metaOf({
    id: 'strict',
    title: 'Strict',
    config: {
      token: { type: 'url', description: 'x', secret: true },
      count: { type: 'number', description: 'x' },
    },
  });
  const path = join(configDir, 'strict.yaml');
  await writeFile(path, 'token: hunter2-secret\ncount: [1, 2]\ntokn: x\n');
  const read = await readConfigFile(meta);
  assert.deepEqual(read.problems, [
    "config/strict.yaml: token isn't a valid http(s) URL",
    'config/strict.yaml: count must be a single value, not a list or a map',
  ]);
  assert.deepEqual(read.warnings, ["config/strict.yaml has settings Strict doesn't declare (typos?) on line 3"]);
  assert.ok(!JSON.stringify(read).includes('hunter2'));

  await writeFile(path, 'count: 1\ntoken: "hunter2-secret\n');
  const malformed = await readConfigFile(meta);
  assert.equal(malformed.problems.length, 1);
  assert.match(malformed.problems[0]!, /^config\/strict\.yaml isn't valid YAML \(line \d+\)$/);
  assert.ok(!JSON.stringify(malformed).includes('hunter2'));
});

test('a value in the file wins over chat, the database and the default, and can’t be set or unset from chat', async () => {
  const defs = { mode: { type: 'string' as const, description: 'x', default: 'a' } };
  defineSettings('pinned', defs);
  await setSetting('pinned', 'mode', 'b', 't');
  assert.deepEqual(resolve('pinned', 'mode'), { value: 'b', source: 'db', envName: '' });
  defineSettings('pinned', defs, { file: new Map([['mode', 'c']]) });
  assert.deepEqual(resolve('pinned', 'mode'), { value: 'c', source: 'file', envName: '' });
  await assert.rejects(setSetting('pinned', 'mode', 'd', 't'), /mode is set in config\/pinned\.yaml; change it there/);
  await assert.rejects(unsetSetting('pinned', 'mode'), /mode is set in config\/pinned\.yaml/);
  defineSettings('pinned', { key: { type: 'string', description: 'x', secret: true } });
  await assert.rejects(setSetting('pinned', 'key', 'x', 't'), /key is a secret: set it in config\/pinned\.yaml/);
});

test('a missing required setting blocks loading and keeps the settings declared; setting it, then start, loads it', async () => {
  const folder = await plugin('needy', { title: 'Needy', config: { channel: { type: 'id', description: 'x', required: true } } });
  const failed = await loadLate(folder, client);
  assert.equal(
    failed?.reason,
    "`channel` is required and isn't set. Set it with `!admin config set needy channel <value>`, then `!admin plugins start needy`.",
  );
  assert.ok(!plugins.some((p) => p.path === 'local/needy'));
  assert.ok(scopes().includes('needy'), 'declared, so it can be set');
  await setSetting('needy', 'channel', '123456789012345678', 't');
  assert.equal(await loadLate(folder, client), null);
  assert.ok(plugins.some((p) => p.path === 'local/needy'));
});

test('the missing-setting messages: a secret points at the file, a group names its members', async () => {
  const secret = await plugin('secretive', { config: { key: { type: 'string', description: 'x', required: true, secret: true } } });
  assert.equal(
    (await loadLate(secret, client))?.reason,
    '`key` is required. Set it in `config/secretive.yaml`, then `!admin plugins start secretive`.',
  );
  const either = await plugin('either', {
    config: { a: { type: 'string', description: 'x', secret: true }, b: { type: 'string', description: 'x', secret: true } },
    requireOneOf: [['a', 'b']],
  });
  assert.equal(
    (await loadLate(either, client))?.reason,
    'one of `a` / `b` is required. Set it in `config/either.yaml`, then `!admin plugins start either`.',
  );
  // Filled in the file: loads.
  await writeFile(join(configDir, 'either.yaml'), 'a: ""\nb: "set"\n');
  assert.equal(await loadLate(either, client), null);
});

test('an unwritable config folder: a warning for a plugin that can do without its file; reported for one that can’t', async () => {
  const moved = `${configDir}.away`;
  await rename(configDir, moved);
  await writeFile(configDir, 'not a folder');
  try {
    const optional = await plugin('optional', { config: { x: { type: 'string', description: 'x' } } });
    assert.equal(await loadLate(optional, client), null);
    const needs = await plugin('needs', { config: { key: { type: 'string', description: 'x', required: true, secret: true } } });
    assert.match(
      (await loadLate(needs, client))!.reason,
      /`key` is required\. Set it in `config\/needs\.yaml`.*\(couldn't write config\/needs\.yaml/,
    );
  } finally {
    await rm(configDir);
    await rename(moved, configDir);
  }
});

test('review: version must be one line of version characters; every template line is a comment, a key or blank', () => {
  const bad = parseMeta(JSON.stringify({ version: '1.0\nb: "pinned"\n# ', bitbot: { api: '0.6', fluxer: '3', id: 'v' } }));
  assert.ok(bad && 'problem' in bad);
  assert.match(bad.problem, /"version" must be a version number/);
  for (const line of template(metaOf(NOWPLAYING), '!').split('\n')) assert.match(line, /^(#.*|[a-z0-9_]+: ""|)$/, JSON.stringify(line));
});

test('review: requireOneOf takes own, distinct, bot-wide settings only', () => {
  const config = {
    a: { type: 'string', description: 'x' },
    b: { type: 'string', description: 'x' },
    g: { type: 'id', description: 'x', perGuild: true },
  };
  assert.match(problemOf({ config, requireOneOf: [['constructor', 'toString']] }), /aren't in "bitbot.config": constructor, toString/);
  assert.match(problemOf({ config, requireOneOf: [['a', '__proto__']] }), /__proto__/);
  assert.match(problemOf({ config, requireOneOf: [['a', 'a']] }), /names a setting twice/);
  assert.match(
    problemOf({
      config,
      requireOneOf: [
        ['a', 'b'],
        ['b', 'a'],
      ],
    }),
    /listed twice/,
  );
  assert.match(problemOf({ config, requireOneOf: [['a', 'g']] }), /perGuild setting can't be in a group \(g\)/);
});

test('review: a bare null or ~ is unset (a quoted one is text); an unknown key is named by line only', async () => {
  const meta = metaOf({
    id: 'nulls',
    title: 'Nulls',
    config: { a: { type: 'string', description: 'x' }, b: { type: 'string', description: 'x' }, c: { type: 'string', description: 'x' } },
  });
  await writeFile(join(configDir, 'nulls.yaml'), 'a: null\nb: ~\nc: "null"\nsk-live-hunter2: a\nconstructor: x\n0123abcdhunter2: a\n');
  const read = await readConfigFile(meta);
  assert.deepEqual(read.values, new Map([['c', 'null']]));
  assert.deepEqual(read.warnings, ["config/nulls.yaml has settings Nulls doesn't declare (typos?) on line 4, line 5, line 6"]);
  assert.ok(!JSON.stringify(read).includes('hunter2'));
});

test('review: missing settings are their own flag (not "waiting for approval"), and the approval entry is cleared', async () => {
  const folder = await plugin('flagged', { config: { k: { type: 'string', description: 'x', required: true } } });
  awaitingApproval.set('local/flagged', { folder, info: {} as never });
  const failed = await loadLate(folder, client);
  assert.equal(failed?.blocked, 'settings');
  assert.ok(!failed?.waiting);
  assert.ok(!awaitingApproval.has('local/flagged'));
});

test('a notice when the example file is written or replaced, none when it is unchanged', async () => {
  const folder = await plugin('noted', {
    title: 'Noted',
    config: { a: { type: 'string', description: 'x', required: true }, b: { type: 'string', description: 'x' } },
  });
  const lines: string[] = [];
  const log = mock.method(console, 'log', (line: string) => void lines.push(line));
  try {
    await loadLate(folder, client); // creates the file; blocked on `a`
    await writeFile(join(configDir, 'noted.yaml'), 'b: "x"\n');
    await loadLate(folder, client);
    await loadLate(folder, client);
  } finally {
    log.mock.restore();
  }
  const notices = lines.filter((l) =>
    /NOTICE .*Noted's settings changed: config\/noted\.example\.yaml has the current template; compare it with config\/noted\.yaml/.test(l),
  );
  assert.equal(notices.length, 1);
});

test('the update prompt names settings added, removed and newly required, and what an enabled plugin will lack', async () => {
  const before = metaOf({ id: 'upd', config: { old: { type: 'string', description: 'x' }, kept: { type: 'string', description: 'x' } } });
  const after = metaOf({
    id: 'upd',
    config: {
      kept: { type: 'string', description: 'x', required: true },
      fresh: { type: 'id', description: 'x', required: true },
      dflt: { type: 'string', description: 'x', required: true, default: 'd' },
      s1: { type: 'string', description: 'x', secret: true },
      s2: { type: 'string', description: 'x', secret: true },
    },
    requireOneOf: [['s1', 's2']],
  });
  defineSettings('upd', before.config!);
  await setSetting('upd', 'kept', 'has a value', 't');
  const plugins = (meta: typeof before) => [{ path: 'local/upd', meta }];
  const pending = [
    { name: 'r', from: 'a', to: 'b', count: 1, commits: [], depsChanged: false, plugins: plugins(after), before: plugins(before) },
  ];
  const { full: text, short } = await describeSettingsChanges(pending, new Set(['local/upd']), '!');
  assert.equal(
    text,
    '⚙️ `local/upd` settings: added `fresh`, `dflt`, `s1`, `s2` · removed `old` · now required: `kept`, `fresh`, `dflt` · now required: one of `s1` / `s2`\n' +
      "  ⚠️ It won't load after the update until they're set: `fresh` is required and isn't set. Set it with `!admin config set upd fresh <value>`; one of `s1` / `s2` is required. Set it in `config/upd.yaml`.",
  );
  // The short form, for a prompt too long for the full one: a count, and what won't load.
  assert.equal(
    short,
    "⚙️ Settings change in 1 plugin(s).\n⚠️ `local/upd` won't load after the update until they're set: `fresh` is required and isn't set. Set it with `!admin config set upd fresh <value>`; one of `s1` / `s2` is required. Set it in `config/upd.yaml`.",
  );
  // Not enabled: the change is listed, without the warning.
  assert.doesNotMatch((await describeSettingsChanges(pending, new Set(), '!')).full, /won't load/);
  // Unchanged settings: no line.
  assert.deepEqual(await describeSettingsChanges([{ ...pending[0]!, before: plugins(after) }], new Set(), '!'), { full: '', short: '' });
});

test('review: a setting field named like an Object method is an unknown field, not a crash', () => {
  for (const field of ['constructor', 'toString', 'hasOwnProperty'])
    assert.equal(
      problemOf({ config: { k: { type: 'string', description: 'x', [field]: 'y' } } }),
      `"bitbot.config": setting "k": unknown field "${field}"`,
    );
});
