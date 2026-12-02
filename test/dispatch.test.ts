import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { Message } from '@fluxerjs/core';
import type { Command } from '../src/plugin.js';

// See repos.test.ts: PLUGINS_DIR first, then dynamic imports.
process.env.PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'bitbot-dispatch-'));
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { handleMessage, resetRefusals } = await import('../src/dispatch.js');
const { commands } = await import('../src/registry.js');
const { resetCooldowns } = await import('../src/cooldown.js');
const { setApplicationOwner } = await import('../src/roles.js');
const { setSetting } = await import('../src/settings.js');

const BOT = '1000';
const GUILD = '2000';

let db: Awaited<ReturnType<typeof openDb>>;
before(async () => {
  db = openDb('sqlite::memory:');
  await migrate(db);
  setDb(db);
});
after(async () => {
  setDb(null);
  await db.destroy();
});
beforeEach(() => {
  resetCooldowns();
  resetRefusals();
  setApplicationOwner('owner');
});

/** What a command saw when it ran (read through last(): asserts would narrow the variable). */
let seen: { name: string; args: string[]; rest: string } | null = null;
const last = () => seen;
const record = (name: string) => async (_m: Message, args: string[], rest: string) => {
  seen = { name, args, rest };
};

const echo: Command = { name: 'echo', description: '', cooldown: 0, run: record('echo') };
const group: Command = {
  name: 'grp',
  description: '',
  cooldown: 0,
  subcommands: [{ name: 'sub', aliases: ['s'], description: '', run: record('grp sub') }],
};
let calls = 0;
const limited: Command = {
  name: 'slow',
  description: '',
  cooldown: 10,
  run: async (_m, args, _rest, ctx) => {
    calls++;
    if (args[0] === 'refund') ctx.refund();
    if (args[0] === 'usage') return ctx.usage();
    if (args[0] === 'throw') throw new Error('boom');
  },
};
const adminOnly: Command = { name: 'secret', description: '', requiredRole: 'admin', run: record('secret') };
const serverOnly: Command = { name: 'here', description: '', guildOnly: true, cooldown: 0, run: record('here') };
for (const c of [echo, group, limited, adminOnly, serverOnly]) commands.set(c.name, c);

/** A message from `author`, in a guild or a DM; its replies are collected. */
function message(content: string, { guildId = null as string | null, author = 'u1' } = {}) {
  const replies: unknown[] = [];
  const m = {
    content,
    guildId,
    channelId: 'c1',
    author: { id: author, bot: false },
    reply: async (r: unknown) => void replies.push(r),
    // No permissions declared by these commands, so the guild is all checkAccess needs.
    resolveGuild: async () => ({ channels: new Map(), members: {} }),
  };
  return { m: m as unknown as Message, replies };
}
const send = async (content: string, opts?: Parameters<typeof message>[1]) => {
  seen = null;
  const { m, replies } = message(content, opts);
  await handleMessage(m, BOT);
  return replies;
};

test('prefix or a mention; the text after the command keeps its spacing', async () => {
  await send('!echo  a   b ');
  assert.deepEqual(last(), { name: 'echo', args: ['a', 'b'], rest: 'a   b' });
  await send(`<@${BOT}> echo hi`);
  assert.equal(last()?.rest, 'hi');
  await send(`<@!${BOT}>echo hi`);
  assert.equal(last()?.name, 'echo');
  await send('echo hi'); // no prefix
  assert.equal(last(), null);
  await send('!nothing');
  assert.equal(last(), null);
});

test('a guild with its own prefix: only that one works there (and a mention); DMs keep the bot-wide one', async () => {
  await setSetting('core', 'prefix', '??', 't', GUILD);
  await send('!echo x', { guildId: GUILD });
  assert.equal(last(), null);
  await send('??echo x', { guildId: GUILD });
  assert.equal(last()?.rest, 'x');
  await send(`<@${BOT}> echo y`, { guildId: GUILD });
  assert.equal(last()?.rest, 'y');
  await send('!echo z');
  assert.equal(last()?.rest, 'z');
});

test('subcommands (and their aliases): rest is what follows the whole path', async () => {
  await send('!GRP   sub  x  y');
  assert.deepEqual(last(), { name: 'grp sub', args: ['x', 'y'], rest: 'x  y' });
  await send('!grp s\tz');
  assert.deepEqual(last(), { name: 'grp sub', args: ['z'], rest: 'z' });
  const replies = await send('!grp'); // a group alone lists what's in it
  assert.match(String(replies[0]), /!grp sub/);
});

test('cooldowns: charged when the use counted; refunded by refund() or usage(); released when it throws', async () => {
  calls = 0;
  await send('!slow refund');
  await send('!slow usage');
  const thrown = await send('!slow throw');
  assert.ok((thrown[0] as { embeds?: unknown[] }).embeds, 'a failure gets the error embed');
  await send('!slow');
  assert.equal(calls, 4, 'none of the first three was charged');
  const waiting = await send('!slow');
  assert.match(String(waiting[0]), /can be used again in/);
  assert.deepEqual(await send('!slow'), [], 'told once per window');
  assert.equal(calls, 4);
  await send('!slow', { author: 'owner' }); // root is exempt
  assert.equal(calls, 5);
});

test("refusals: the reason is given once a minute, not at every try; the command doesn't run", async () => {
  const first = await send('!secret');
  assert.match(String(first[0]), /Only bot admins/);
  assert.deepEqual(await send('!secret'), []);
  assert.equal(last(), null);
  assert.match(String((await send('!secret', { author: 'u2' }))[0]), /Only bot admins/); // someone else is told
  await send('!secret', { author: 'owner' });
  assert.equal(last()?.name, 'secret');
  assert.match(String((await send('!here'))[0]), /only works in a server/);
  await send('??here', { guildId: GUILD }); // this guild's prefix (set above)
  assert.equal(last()?.name, 'here');
});
