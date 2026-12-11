import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Client, EmbedBuilder } from '@fluxerjs/core';

process.env.BITBOT_LOG_CHANNEL = '123';
const { attachLogChannel, createLogger, postStartupLog } = await import('../src/logger.js');

test('lines logged before the first Ready reach the log channel as one message, worst level first; later ones post alone', async (t) => {
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, () => {});
  const sent: EmbedBuilder[] = [];
  const client = {
    user: null as unknown,
    channels: { send: async (_id: string, m: { embeds: EmbedBuilder[] }) => sent.push(...m.embeds) },
  };
  attachLogChannel(client as unknown as Client);
  const log = createLogger('local/x', 'plugin');
  log.info('only the console');
  log.notice('a notice');
  log.warn('a warning');
  const ref = log.error('broke', new Error('boom'));
  assert.equal(sent.length, 0); // not connected yet

  client.user = { id: '1' };
  postStartupLog();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  const { title, description, color } = sent[0]!.toJSON();
  assert.equal(title, '🔴 Startup: 1 error, 1 warning, 1 notice');
  assert.equal(color, 0xef4444);
  assert.deepEqual(description!.split('\n'), [
    '🔵 `local/x` a notice',
    '🟡 `local/x` a warning',
    `🔴 \`local/x\` broke: boom (ref ${ref})`,
  ]);

  log.warn('later');
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.toJSON().description, 'later');
  postStartupLog(); // only the first call posts
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 2);
});
