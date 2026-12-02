import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { type Client, Events } from '@fluxerjs/core';
import { onReactions, sameEmoji } from '../src/reactions.js';

test('sameEmoji ignores the variation selector the gateway may drop', () => {
  assert.ok(sameEmoji('⬅', '⬅️'));
  assert.ok(sameEmoji('✅', '✅'));
  assert.ok(!sameEmoji('❌', '✅'));
  assert.ok(!sameEmoji(null, '✅'));
});

test('onReactions: presses on that message only, batched ones too; removals when asked; stop detaches', () => {
  const client = new EventEmitter() as unknown as Client;
  const pressed: string[] = [];
  const stop = onReactions(client, 'm1', (user, emoji) => pressed.push(`${user}:${emoji}`), { removals: true });
  const one = (messageId: string, userId: string, name: string) => ({ messageId, userId, emoji: { name } });
  client.emit(Events.MessageReactionAdd, one('m1', 'u1', 'a'));
  client.emit(Events.MessageReactionAdd, one('other', 'u1', 'b'));
  client.emit(Events.MessageReactionAddMany, {
    messageId: 'm1',
    reactions: [
      { userId: 'u2', emoji: { name: 'c' } },
      { userId: 'u3', emoji: { name: 'd' } },
    ],
  });
  client.emit(Events.MessageReactionRemove, one('m1', 'u1', 'a'));
  assert.deepEqual(pressed, ['u1:a', 'u2:c', 'u3:d', 'u1:a']);
  stop();
  client.emit(Events.MessageReactionAdd, one('m1', 'u1', 'e'));
  assert.equal(pressed.length, 4);
  assert.equal((client as unknown as EventEmitter).listenerCount(Events.MessageReactionAdd), 0);
});
