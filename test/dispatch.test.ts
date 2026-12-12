import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Events, type Message } from '@fluxerjs/core';
import type { Command, CommandContext } from '../src/plugin.js';

// See repos.test.ts: BITBOT_PLUGINS_DIR first, then dynamic imports.
process.env.BITBOT_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'bitbot-dispatch-'));
process.env.BITBOT_CONFIG_DIR = `${process.env.BITBOT_PLUGINS_DIR}/config`; // never the checkout's config/
const { migrate, openDb, setDb } = await import('../src/db/index.js');
const { handleMessage, punctuationPrompt, resetRefusals } = await import('../src/dispatch.js');
const { commands } = await import('../src/registry.js');
const { resetCooldowns } = await import('../src/cooldown.js');
const { setApplicationOwner, setRoles } = await import('../src/roles.js');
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
let seen: { name: string; args: string[]; rest: string; invokedAs: string } | null = null;
const last = () => seen;
const record = (name: string) => async (ctx: CommandContext) => {
  seen = { name, args: ctx.args, rest: ctx.rest, invokedAs: ctx.invokedAs };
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
  run: async (ctx) => {
    calls++;
    if (ctx.args[0] === 'refund') ctx.refund();
    if (ctx.args[0] === 'usage') return ctx.usage();
    if (ctx.args[0] === 'throw') throw new Error('boom');
  },
};
const adminOnly: Command = { name: 'secret', description: '', requiredRole: 'admin', run: record('secret') };
// An admin command with a stricter subcommand: the subcommand needs both roles (root holds both).
const adminGroup: Command = {
  name: 'acc',
  description: '',
  requiredRole: 'admin',
  cooldown: 0,
  subcommands: [
    { name: 'check', description: '', run: record('acc check') },
    { name: 'nuke', description: '', requiredRole: 'root', run: record('acc nuke') },
  ],
};
const serverOnly: Command = { name: 'here', description: '', guildOnly: true, cooldown: 0, run: record('here') };
let inspected: Record<string, unknown> | null = null;
const inspect: Command = {
  name: 'inspect',
  aliases: ['insp'],
  description: '',
  cooldown: 0,
  run: async (ctx) => {
    const guild = await ctx.guild();
    const again = await ctx.guild();
    const member = (await ctx.member()) as unknown as { id: string } | null;
    inspected = {
      user: ctx.user.id,
      guildId: ctx.guildId,
      isDM: ctx.isDM,
      channelId: ctx.channelId,
      invokedAs: ctx.invokedAs,
      sameGuild: guild === again,
      member: member?.id ?? null,
      attachments: ctx.attachments.length,
      aborted: ctx.signal.aborted,
      hasMessage: ctx.message !== null,
    };
  },
};
let given: Record<string, unknown> | null = null;
/** Read through a function: asserts would narrow the variable. */
const gotten = () => given;
let gives = 0;
const giveCmd: Command = {
  name: 'give',
  description: '',
  cooldown: 10,
  options: [
    { name: 'user', type: 'user' },
    { name: 'amount', type: 'int', min: 1, max: 1000, default: 10 },
    { name: 'dry', type: 'bool', default: false },
    { name: 'reason', type: 'string', rest: true, required: false },
  ],
  run: async (ctx) => {
    gives++;
    given = { ...ctx.options, user: (ctx.options.user as { id: string }).id };
  },
};
const roleCmd: Command = { name: 'grant', description: '', cooldown: 0, options: [{ name: 'role', type: 'role' }], run: record('grant') };
const signals: AbortSignal[] = [];
const sig: Command = { name: 'sig', description: '', cooldown: 0, run: async (ctx) => void signals.push(ctx.signal) };
commands.set(sig.name, sig);
for (const c of [echo, group, limited, adminOnly, adminGroup, serverOnly, inspect, giveCmd, roleCmd]) commands.set(c.name, c);

let guildLookups = 0;
/**
 * The answer the next reaction prompt gets (✅, ❌, or null: none, so it times out). The caller presses it
 * once the bot has added the prompt's last reaction.
 */
let promptAnswer: string | null = null;
const listeners = new Map<string, ((p: unknown) => void)[]>();
const client = {
  user: { id: BOT },
  users: { resolve: async (id: string) => (id.startsWith('9') ? Promise.reject(new Error('Unknown User')) : { id }) },
  on(event: string, listener: (p: unknown) => void) {
    listeners.set(event, [...(listeners.get(event) ?? []), listener]);
  },
  off() {},
};
const press = (name: string) => {
  for (const l of listeners.get(Events.MessageReactionAdd) ?? []) l({ messageId: 'prompt', userId: 'u1', emoji: { name } });
};
/** A message from `author`, in a guild or a DM; its replies are collected (each can be a prompt). */
function message(content: string, { guildId = null as string | null, author = 'u1' } = {}) {
  const replies: unknown[] = [];
  const m = {
    content,
    guildId,
    channelId: 'c1',
    client,
    author: { id: author, bot: false },
    attachments: new Map(),
    reply: async (r: unknown) => {
      replies.push(r);
      const answer = promptAnswer;
      return {
        id: 'prompt',
        react: async (emoji: string) => {
          if (emoji === '❌' && answer) setImmediate(() => press(answer));
        },
        edit: async () => {},
        removeAllReactions: async () => {},
        removeReaction: async () => {},
      };
    },
    // No permissions declared by these commands, so the guild is all checkAccess needs.
    resolveGuild: async () => {
      guildLookups++;
      return {
        channels: new Map(),
        roles: new Map([['400', { id: '400', name: 'Mods' }]]),
        fetchRoles: async () => [],
        members: { resolve: async (id: string) => ({ id, member: true }) },
      };
    },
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
  assert.deepEqual(last(), { name: 'echo', args: ['a', 'b'], rest: 'a   b', invokedAs: 'echo' });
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
  assert.deepEqual(last(), { name: 'grp sub', args: ['x', 'y'], rest: 'x  y', invokedAs: 'grp sub' });
  await send('!grp s\tz');
  assert.deepEqual(last(), { name: 'grp sub', args: ['z'], rest: 'z', invokedAs: 'grp s' });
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

test('a subcommand can require a stricter role than its group: admins are refused it, root is not', async () => {
  setRoles('roles:\n  admin:\n    users: ["555"]\n');
  try {
    await send('!acc check', { author: '555' });
    assert.equal(last()?.name, 'acc check');
    assert.match(String((await send('!acc nuke', { author: '555' }))[0]), /Only bot root/);
    assert.equal(last(), null);
    await send('!acc nuke', { author: 'owner' });
    assert.equal(last()?.name, 'acc nuke');
    const { whoCanUse } = await import('../src/help.js');
    const { resolveCommand } = await import('../src/registry.js');
    assert.equal(whoCanUse(resolveCommand('acc', ['nuke'])!.command), 'Bot root'); // !help says so
  } finally {
    setRoles('');
  }
});

test('a command whose plugin is stopped: not run if the stop came first; cut off mid-run (forced) gets a plain reply, not the error', async () => {
  const { PluginLoad } = await import('../src/guard.js');
  const load = new PluginLoad('local/st');
  let release: () => void = () => {};
  const cmd = {
    name: 'stp',
    description: '',
    cooldown: 0,
    origin: 'local/st',
    load,
    run: async (ctx: CommandContext) => {
      seen = { name: 'stp', args: ctx.args, rest: ctx.rest, invokedAs: ctx.invokedAs };
      await new Promise<void>((resolve) => (release = resolve));
      ctx.signal.throwIfAborted();
    },
  };
  commands.set('stp', cmd);
  try {
    // Mid-run: forced stop aborts the signal; the AbortError gets the plain reply.
    const running = send('!stp');
    await new Promise((r) => setImmediate(r));
    assert.equal(load.runs, 1, 'counted, so a graceful stop waits for it');
    load.controller.abort(new DOMException('stopped', 'AbortError'));
    release();
    assert.deepEqual((await running).map(String), ["`local/st` isn't running anymore (it was stopped)."]);
    assert.equal(load.runs, 0);
    // Resolved, then the stop began before it ran: not run.
    load.stopping = true;
    assert.deepEqual((await send('!stp')).map(String), ["`local/st` isn't running anymore (it was stopped)."]);
    assert.equal(last(), null);
  } finally {
    commands.delete('stp');
  }
});

test('the context: who and where, the alias as typed, and the guild looked up once for the check and the command', async () => {
  guildLookups = 0;
  await send('??insp', { guildId: GUILD, author: 'u3' }); // this guild's prefix (set above)
  assert.deepEqual(inspected, {
    user: 'u3',
    guildId: GUILD,
    isDM: false,
    channelId: 'c1',
    invokedAs: 'insp',
    sameGuild: true,
    member: 'u3',
    attachments: 0,
    aborted: false,
    hasMessage: true,
  });
  assert.equal(guildLookups, 1, 'checkAccess and the command share one lookup');

  await send('!inspect');
  assert.equal(inspected!.isDM, true);
  assert.equal(inspected!.member, null);
});

const BOB = '111111111111111111';
const GHOST = '999999999999999999';

test('typed options: parsed into ctx.options; wrong input gets one line and the usage, and no cooldown charge', async () => {
  await setSetting('core', 'punctuation', 'ask', 't');
  gives = 0;
  const wrong = await send(`!give <@${BOB}> 5000`);
  assert.equal(wrong.length, 1);
  assert.equal(wrong[0], '`amount` must be 1 to 1000\nUsage: `!give <user> [amount] [dry] [reason...]`');
  assert.match(String((await send(`!give ${GHOST}`))[0]), /couldn't find a user `999999999999999999`/, 'a failed lookup');
  assert.match(String((await send('!give'))[0]), /`user` is missing/);
  assert.equal(gives, 0);

  // Nothing was charged: this one runs.
  await send(`!give <@${BOB}> --reason thanks  for "all" --dry`);
  assert.deepEqual(given, { user: BOB, amount: 10, dry: false, reason: 'thanks  for "all" --dry' });
  assert.equal(gives, 1);
  assert.match(String((await send(`!give ${BOB}`))[0]), /can be used again/, 'a run is charged');
  // On cooldown (already told once): refused before any parsing, question or lookup, so no reply at all.
  assert.equal((await send(`!give ${BOB} 5000`)).length, 0, 'no parse error');
  assert.equal((await send(`!give ${BOB} “7”`)).length, 0, 'no question');
  assert.equal((await send(`!give ${GHOST}`)).length, 0, 'no lookup');
});

test('member/channel/role options make a command guild-only; a role by name', async () => {
  assert.match(String((await send('!grant mods'))[0]), /only works in a server/);
  await send('??grant mods', { guildId: GUILD }); // this guild's prefix (set above)
  assert.equal(last()?.name, 'grant');
});

test('phone punctuation: ask (yes, no, timeout), fix, refuse; the cooldown is charged once', async () => {
  const typed = `!give ${BOB} “7” —dry`;
  punctuationPrompt.timeoutMs = 50;
  try {
    await setSetting('core', 'punctuation', 'ask', 't');
    // ❌ and the timeout release the window: no cooldown reset between these, and the ✅ still runs.
    resetCooldowns();
    for (const answer of ['❌', null]) {
      gives = 0;
      promptAnswer = answer;
      const replies = await send(typed);
      assert.match(String(replies[0]), /Did you mean `!give 111111111111111111 "7" --dry`\?/);
      assert.equal(gives, 0, `declined: ${answer}`);
    }
    promptAnswer = '✅';
    await send(typed);
    assert.equal(gives, 1);
    assert.deepEqual(given, { user: BOB, amount: 7, dry: true, reason: undefined });
    promptAnswer = null;
    assert.match(String((await send(`!give ${BOB}`))[0]), /can be used again/, 'charged once, when it ran');

    // Curly quotes before the rest value are fixed; the rest value itself is kept as typed.
    resetCooldowns();
    await setSetting('core', 'punctuation', 'fix', 't');
    gives = 0;
    assert.deepEqual(await send(`!give ${BOB} “5” no hello —dry`), []);
    assert.deepEqual(given, { user: BOB, amount: 5, dry: false, reason: 'hello —dry' }, 'the silent case: text in a rest value');
    resetCooldowns();
    await send(`!give ${BOB} —dry`);
    assert.equal(gotten()!.dry, true);

    resetCooldowns();
    await setSetting('core', 'punctuation', 'refuse', 't');
    gives = 0;
    const refused = await send(typed);
    assert.match(String(refused[0]), /two hyphens.*straight quotes.*`!give 111111111111111111 "7" --dry`/);
    assert.equal(gives, 0);
  } finally {
    promptAnswer = null;
    punctuationPrompt.timeoutMs = 60_000;
    await setSetting('core', 'punctuation', 'ask', 't');
  }
});

test('ctx.signal is a new signal for each run', async () => {
  await send('!sig');
  await send('!sig');
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.ok(signals.every((s) => !s.aborted));
});
