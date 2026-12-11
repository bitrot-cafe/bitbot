import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
process.env.BITBOT_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'bitbot-commands-'));
process.env.BITBOT_CONFIG_DIR = `${process.env.BITBOT_PLUGINS_DIR}/config`; // never the checkout's config/
await import('../src/commands.js');
const { commands, resolveCommand } = await import('../src/registry.js');
const { corePaths, findClashes } = await import('../src/loader.js');

test("aliases: !version and !uptime are !about, and plugins can't claim them", () => {
  const about = commands.get('about');
  assert.ok(about);
  assert.equal(resolveCommand('version', [])?.command, about);
  assert.equal(resolveCommand('UPTIME', [])?.command, about);
  const clashes = findClashes([{ path: 'x/stats', commands: [{ name: 'uptime', description: '' }] }], corePaths());
  assert.match(clashes.get('x/stats')!, /core command/);
});
