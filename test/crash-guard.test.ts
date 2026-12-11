import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/index.js';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
process.env.BITBOT_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'bitbot-crash-guard-'));
process.env.BITBOT_CONFIG_DIR = `${process.env.BITBOT_PLUGINS_DIR}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { guardCrashLoop } = await import('../src/crash-guard.js');
const { recordCrash } = await import('../src/crashes.js');
const { enabledPaths } = await import('../src/repos.js');
const config = await import('../src/config.js');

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

test('at startup: a plugin that crashed the bot 3 times is disabled, audited and reported; one no longer enabled is left alone', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const now = Date.now();
  await db.insertInto('plugins_enabled').values({ path: 'local/bad', enabled_at: 'x', enabled_by: 't' }).execute();
  for (const via of ['stack', 'context', 'context'] as const) await recordCrash('local/bad', via, now - 1000);
  for (let i = 0; i < 3; i++) await recordCrash('local/gone', 'stack', now - 1000);
  await guardCrashLoop();
  assert.ok(!(await enabledPaths()).has('local/bad'));
  const row = await db.selectFrom('audit_log').selectAll().where('action', '=', 'plugin.disable').executeTakeFirstOrThrow();
  assert.equal(row.target, 'local/bad');
  assert.deepEqual(JSON.parse(row.details!), { by: 'crash guard', crashes: 3, traced: 1 });
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /local\/bad: it crashed the bot 3 times .*1 traced by stack frames, 2 inferred/);
  assert.equal(config.safeMode, false);
});

test('at startup: 3 crashes not traced to a plugin start the bot in safe mode', async () => {
  for (let i = 0; i < 3; i++) await recordCrash(null);
  await guardCrashLoop();
  assert.equal(config.safeMode, true);
  assert.match(config.safeModeReason, /crashed 3 times/);
});
