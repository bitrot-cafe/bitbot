import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/index.js';

process.env.BITBOT_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'bitbot-crashes-'));
process.env.BITBOT_CONFIG_DIR = `${process.env.BITBOT_PLUGINS_DIR}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { checkCrashes, clearCrashes, CRASH_WINDOW_MS, judge, recordCrash, restoreCrashes } = await import('../src/crashes.js');
const { createStore } = await import('../src/store.js');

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

const at = (minutesAgo: number, now: number) => now - minutesAgo * 60_000;

test('judge: 3 crashes within the window disable the plugin blamed; 3 unblamed ones mean safe mode', () => {
  const now = Date.now();
  const crash = (minutesAgo: number, plugin: string | null) => ({ at: at(minutesAgo, now), plugin });
  assert.deepEqual(judge([crash(1, 'a'), crash(2, 'a')], now), {
    disable: [],
    safeMode: false,
    keep: [crash(1, 'a'), crash(2, 'a')],
    behind: {},
  });
  const v = judge([crash(1, 'a'), crash(2, 'a'), crash(3, 'a'), crash(1, 'b'), crash(1, null), crash(2, null)], now);
  assert.deepEqual(v.disable, ['a']);
  assert.equal(v.safeMode, false, 'plugin crashes are not counted as unblamed');
  assert.deepEqual(v.keep, [crash(1, 'b'), crash(1, null), crash(2, null)], 'what was acted on is cleared');
  assert.equal(judge([crash(1, null), crash(2, null), crash(9, null)], now).safeMode, true);
  assert.deepEqual(
    judge([crash(1, null), crash(2, null), crash(11, null)], now),
    { disable: [], safeMode: false, keep: [crash(1, null), crash(2, null)], behind: {} },
    'older than the window: dropped',
  );
});

test('records are stored, acted on once, and cleared when the plugin is disabled', async () => {
  const now = Date.now();
  for (const m of [3, 2, 1]) await recordCrash('local/x', m === 1 ? 'context' : 'stack', at(m, now));
  await recordCrash(null, undefined, at(1, now));
  const first = await checkCrashes(now);
  assert.deepEqual(first.disable, ['local/x']);
  assert.deepEqual(
    first.behind['local/x']!.map((c) => c.via),
    ['stack', 'stack', 'context'],
  );
  // The next start (e.g. after re-enabling it right away) doesn't disable it again.
  assert.deepEqual((await checkCrashes(now)).disable, []);
  assert.deepEqual(await createStore('core').get('crashes'), [{ at: at(1, now), plugin: null }]);

  for (const m of [3, 2]) await recordCrash('local/y', 'stack', at(m, now));
  await clearCrashes('local/y'); // disabled by hand
  await recordCrash('local/y', 'stack', now);
  assert.deepEqual((await checkCrashes(now)).disable, [], 'one crash since it was disabled');

  // Old records are dropped as new ones are written.
  await recordCrash('local/z', 'stack', now + CRASH_WINDOW_MS + 1);
  const stored = (await createStore('core').get<{ plugin: string }[]>('crashes'))!;
  assert.deepEqual(
    stored.map((c) => c.plugin),
    ['local/z'],
  );

  // A disable that failed puts its records back, in order.
  await restoreCrashes([{ at: now - 1, plugin: 'local/w', via: 'stack' }]);
  assert.deepEqual(
    (await createStore('core').get<{ plugin: string }[]>('crashes'))!.map((c) => c.plugin),
    ['local/w', 'local/z'],
  );
});

test("recordCrash never throws, even when the database doesn't work", async () => {
  setDb(null);
  const original = console.warn;
  console.warn = () => {};
  try {
    await recordCrash('local/x');
  } finally {
    console.warn = original;
    setDb(db);
  }
});
