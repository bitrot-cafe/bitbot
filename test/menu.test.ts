import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { test } from 'node:test';
import { type Client, Events, type Message, type MessageSendOptions } from '@fluxerjs/core';
import { abortLoad, beginStop, guardListeners, newLoad, removeListeners, runAs, runSignal } from '../src/guard.js';
import { confirm as coreConfirm } from '../src/confirm.js';
import { Engine, menusFor, openMenus } from '../src/menu.js';

const BOT = '1';
const CALLER = '2';
const OTHER = '3';

type Fake = {
  id: string;
  author: { id: string };
  client: unknown;
  content: string;
  embeds: unknown[];
  reactions: string[];
  deleted: number;
  react: (emoji: string) => Promise<void>;
  removeAllReactions: () => Promise<void>;
  removeReaction: (emoji: string, userId?: string) => Promise<void>;
  edit: (o: MessageSendOptions) => Promise<void>;
  delete: () => Promise<void>;
};

/** A fake client and channel: messages the bot posts record their content, embeds and reactions. */
const refused = () => Object.assign(new Error('Missing Permissions'), { statusCode: 403 });

function harness({ canReact = true, canManage = true, slowEdits = false } = {}) {
  const client = Object.assign(new EventEmitter(), { user: { id: BOT } }) as unknown as Client & EventEmitter;
  guardListeners(client);
  const posted: Fake[] = [];
  let n = 0;
  function fake(options: MessageSendOptions): Fake {
    const m: Fake = {
      id: `m${++n}`,
      author: { id: BOT },
      client,
      content: options.content ?? '',
      embeds: (options.embeds ?? []) as unknown[],
      reactions: [],
      deleted: 0,
      react: async (emoji: string) => {
        if (!canReact) throw refused();
        m.reactions.push(emoji);
      },
      removeAllReactions: async () => {
        if (!canManage) throw refused();
        m.reactions = [];
      },
      removeReaction: async (emoji: string, userId?: string) => {
        if (!userId) return void (m.reactions = m.reactions.filter((e) => e !== emoji));
        if (!canManage) throw refused();
        client.emit(Events.MessageReactionRemove, { messageId: m.id, userId, emoji: { name: emoji } });
      },
      edit: async (o: MessageSendOptions) => {
        if (slowEdits) await new Promise((r) => setTimeout(r, 200));
        m.content = o.content ?? '';
        m.embeds = (o.embeds ?? []) as unknown[];
      },
      delete: async () => void m.deleted++,
    };
    posted.push(m);
    return m;
  }
  const reply = async (options: MessageSendOptions) => fake(options) as unknown as Message;
  const last = () => posted.at(-1)!;
  const press = (emoji: string, userId = CALLER, messageId = last().id) =>
    client.emit(Events.MessageReactionAdd, { messageId, userId, emoji: { name: emoji } });
  const unpress = (emoji: string, userId = CALLER, messageId = last().id) =>
    client.emit(Events.MessageReactionRemove, { messageId, userId, emoji: { name: emoji } });
  const say = (content: string, { userId = CALLER, to = last().id as string | null } = {}) =>
    client.emit(Events.MessageCreate, {
      author: { id: userId, bot: false },
      content,
      messageReference: to ? { messageId: to, channelId: 'c', guildId: null } : null,
      delete: async () => {},
    });
  const menus = (owner?: Parameters<typeof menusFor>[1]) => menusFor({ client, userId: CALLER, reply, prefix: '!', botId: BOT }, owner);
  return { client, posted, last, press, unpress, say, reply, menus };
}

/** Let pending events and edits settle. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

test('confirm: ✅ from the caller confirms; others are ignored; the hint becomes the outcome', async () => {
  const h = harness();
  const before = openMenus();
  const answer = h.menus().api.confirm('Delete it?');
  await settle();
  assert.deepEqual(h.last().reactions, ['✅', '❌']);
  assert.match(h.last().content, /^Delete it\?\n\n✅ to go ahead, ❌ to cancel \(2m\)\.$/);
  h.press('✅', OTHER);
  h.press('✅', BOT);
  await settle();
  h.press('✅');
  assert.equal(await answer, true);
  assert.equal(h.last().content, 'Delete it?\n\n✅ Confirmed.');
  assert.deepEqual(h.last().reactions, []);
  assert.equal(openMenus(), before);
});

test('❌ cancels at any step; a step after the end resolves empty at once and posts nothing', async () => {
  const h = harness();
  const menu = h.menus().api.menu();
  const picked = menu.buttons('How?', [{ emoji: '✂️', label: 'split', value: 'split' }]);
  await settle();
  assert.match(h.last().content, /✂️ split · ❌ cancel \(2m\)/);
  h.press('❌');
  assert.equal(await picked, null);
  assert.equal(menu.ended, 'cancelled');
  assert.equal(h.last().content, 'How?\n\n❌ Cancelled.');
  assert.equal(await menu.confirm('Again?'), false);
  assert.equal(await menu.ask('Name?'), null);
  assert.equal(h.posted.length, 1);
});

test('one step at a time; steps share one message', async () => {
  const h = harness();
  const menu = h.menus().api.menu();
  const first = menu.confirm('One?');
  await assert.rejects(async () => menu.confirm('Two?'), /already waiting/);
  await settle();
  h.press('✅');
  assert.equal(await first, true);
  const second = menu.buttons('Next?', [{ emoji: '🅰️', label: 'a', value: 1 }]);
  await settle();
  assert.equal(h.posted.length, 1, 'the same message');
  assert.deepEqual(h.last().reactions, ['🅰️', '❌'], 'cleared and re-added in order (Manage messages)');
  h.press('🅰️');
  assert.equal(await second, 1);
  await menu.done('All done.');
  assert.equal(h.last().content, 'All done.');
  assert.equal(menu.ended, 'done');
});

test('choose: numbered pages, turned with arrows (batched and without the variation selector), picked by number', async () => {
  const h = harness();
  const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const picked = h.menus().api.choose(items, { title: 'Letters', render: (x, i) => `${x}${i}` });
  await settle();
  const embed = () => (h.last().embeds[0] as { data: { description?: string; footer?: { text: string }; title?: string } }).data;
  assert.equal(embed().title, 'Letters');
  assert.match(embed().description!, /^1️⃣ a0\n2️⃣ b1/);
  assert.equal(embed().footer?.text, 'Page 1/2');
  assert.deepEqual(h.last().reactions, ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '⬅️', '➡️', '❌']);
  h.client.emit(Events.MessageReactionAddMany, { messageId: h.last().id, reactions: [{ userId: CALLER, emoji: { name: '➡' } }] });
  await settle();
  assert.equal(embed().footer?.text, 'Page 2/2');
  assert.match(embed().description!, /^1️⃣ f5\n2️⃣ g6$/);
  h.press('3️⃣'); // nothing there on this page
  await settle();
  h.press('2️⃣');
  assert.equal(await picked, 'g');
});

test('repeat presses: tidied with Manage messages; without it, taking an arrow off also turns the page', async () => {
  for (const canManage of [true, false]) {
    const h = harness({ canManage });
    const menu = h.menus().api.menu();
    void menu.choose(['a', 'b', 'c'], { render: (x) => x, pageSize: 1 });
    await settle();
    const footer = () => (h.last().embeds[0] as { data: { footer?: { text: string } } }).data.footer?.text;
    h.press('➡️');
    await settle();
    assert.equal(footer(), 'Page 2/3', `manage ${canManage}`);
    if (canManage)
      h.press('➡️'); // the bot took the first press off: pressed again
    else h.unpress('➡️'); // can't be taken off: taking it off counts
    await settle();
    assert.equal(footer(), 'Page 3/3', `manage ${canManage}`);
    await menu.done();
  }
});

test('presses while one is being handled are dropped', async () => {
  const h = harness();
  const menu = h.menus().api.menu();
  void menu.choose(['a', 'b', 'c'], { render: (x) => x, pageSize: 1 });
  await settle();
  h.press('➡️');
  h.press('➡️', CALLER);
  await settle();
  assert.equal((h.last().embeds[0] as { data: { footer?: { text: string } } }).data.footer?.text, 'Page 2/3');
  await menu.done();
});

test('ask: only a reply to the menu from the caller counts; validate re-asks and deletes nothing', async () => {
  const h = harness();
  const menu = h.menus().api.menu();
  const name = menu.ask('New name?', { validate: (t) => (/^\w{2,}$/.test(t) ? undefined : `"${t}" isn't valid.`) });
  await settle();
  assert.match(h.last().content, /Reply to this message to answer, or ❌ to cancel/);
  h.say('plain chat', { to: null }); // an ordinary message: never read
  h.say('other', { userId: OTHER }); // someone else's reply
  h.say('elsewhere', { to: 'm999' }); // a reply to another message
  h.say('!help'); // a command
  h.say(`<@${BOT}> help`);
  await settle();
  assert.equal(menu.ended, null);
  h.say('x');
  await settle();
  assert.match(h.last().content, /^"x" isn't valid\.\n\nNew name\?/);
  h.say('  good_name ');
  assert.equal(await name, 'good_name');
  assert.ok(h.posted.every((m) => m.deleted === 0));
  await menu.done();
});

test('the idle timeout ends a menu; an answer restarts it', async () => {
  const h = harness();
  const menu = new Engine({ client: h.client, send: h.reply, mayAnswer: (id) => id === CALLER, timeout: 60 });
  void menu.choose(['a', 'b'], { render: (x) => x, pageSize: 1 });
  await new Promise((r) => setTimeout(r, 40));
  h.press('➡️');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(menu.ended, null, 'the press restarted it');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(menu.ended, 'timeout');
  assert.match(h.last().content, /⏱️ Timed out\.$/);
  assert.deepEqual(h.last().reactions, []);
});

test('no Add Reactions: the menu says so and ends', async () => {
  const h = harness({ canReact: false });
  const before = openMenus();
  const menu = h.menus().api.menu();
  assert.equal(await menu.confirm('Go?'), false);
  assert.equal(menu.ended, 'unusable');
  assert.match(h.last().content, /can't add reactions here/);
  assert.equal(openMenus(), before);
});

test('a callback that throws rejects the step and ends the menu', async () => {
  const h = harness();
  const menu = h.menus().api.menu();
  const picked = menu.choose(['a', 'b'], {
    pageSize: 1,
    render: (x) => {
      if (x === 'b') throw new Error('render broke');
      return x;
    },
  });
  await settle();
  h.press('➡️');
  await assert.rejects(picked, /render broke/);
  assert.equal(menu.ended, 'cancelled');
  assert.match(h.last().content, /something went wrong/);
});

test('a plugin starting to stop ends its menus at once; other plugins’ and the core’s keep working', async () => {
  const h = harness();
  const a = newLoad('local/menu-a');
  const b = newLoad('local/menu-b');
  // Opened from inside plugin A's command: the shared listeners must not become A's.
  const aMenu = await runAs(a, async () => {
    const m = h.menus(a).api.menu();
    const answer = m.confirm('A?');
    await settle();
    return { m, answer };
  });
  const bMenu = h.menus(b).api.menu();
  const bAnswer = bMenu.confirm('B?');
  const core = new Engine({ client: h.client, send: h.reply, mayAnswer: (id) => id === CALLER });
  const coreAnswer = core.confirm('Core?');
  await settle();
  const [mA, mB, mCore] = h.posted;
  beginStop(a, 'the plugin was stopped');
  removeListeners(a);
  assert.equal(await aMenu.answer, false);
  assert.equal(aMenu.m.ended, 'stopped');
  await settle(); // the step resolves first; the message is tidied after
  assert.equal(mA!.content, 'A?\n\nClosed: the plugin was stopped.');
  h.press('✅', CALLER, mB!.id);
  h.press('✅', CALLER, mCore!.id);
  assert.equal(await bAnswer, true);
  assert.equal(await coreAnswer, true);
  abortLoad(b, 'the bot is shutting down');
  const late = h.menus(b).api.menu();
  assert.equal(await late.confirm('Late?'), false, "a stopped plugin's new menu ends before posting");
  assert.equal(h.posted.length, 3);
});

test('a menu still open when its command returns is ended (content kept); a paged list carries on', async () => {
  const h = harness();
  const before = openMenus();
  const run = h.menus();
  void run.api.menu().confirm('Left open?');
  const paged = await run.api.paginate(['one', 'two']);
  await settle();
  assert.equal(openMenus() - before, 2);
  run.close();
  await settle();
  assert.equal(h.posted[0]!.content, 'Left open?');
  assert.deepEqual(h.posted[0]!.reactions, []);
  assert.equal(openMenus() - before, 1, 'the paged list is still open');
  assert.match(paged!.content, /^one\n\nPage 1\/2 · ⬅️ ➡️ to turn the page$/);
  h.press('➡️', CALLER, paged!.id);
  await settle();
  assert.match(paged!.content, /^two\n\nPage 2\/2/);
  // A single page: posted, nothing to turn.
  const single = await run.api.paginate({ count: 1, render: () => 'only' });
  assert.equal(single!.content, 'only');
  assert.deepEqual((single as unknown as { reactions: string[] }).reactions, []);
});

test('two menus by one user in one channel both work', async () => {
  const h = harness();
  const one = h.menus().api.confirm('One?');
  const two = h.menus().api.confirm('Two?');
  await settle();
  const [m1, m2] = h.posted;
  h.press('❌', CALLER, m1!.id);
  h.press('✅', CALLER, m2!.id);
  assert.deepEqual(await Promise.all([one, two]), [false, true]);
});

test('ctx.signal per run: aborted with its parent while the run lasts; after it, detached and never fired', () => {
  const parent = new AbortController();
  const first = runSignal(parent.signal);
  let fired = 0;
  first.signal.addEventListener('abort', () => fired++);
  first.detach();
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0, 'nothing of the run left on the parent');
  const second = runSignal(parent.signal);
  assert.notEqual(second.signal, first.signal);
  parent.abort(new Error('the plugin was stopped'));
  assert.equal(fired, 0);
  assert.ok(second.signal.aborted);
  assert.equal((second.signal.reason as Error).message, 'the plugin was stopped');
  assert.ok(runSignal(parent.signal).signal.aborted, 'already aborted: born aborted');
});

test('choose with your own page look; status between steps takes the reactions off and pauses the timeout', async () => {
  const h = harness();
  const menu = new Engine({ client: h.client, send: h.reply, mayAnswer: (id) => id === CALLER, timeout: 50 });
  const picked = menu.choose(['x', 'y', 'z'], {
    pageSize: 2,
    page: (entries, page, pages) => `${entries.map((e) => `${e.emoji}=${e.item}@${e.index}`).join(' ')} (${page + 1}/${pages})`,
  });
  await settle();
  assert.match(h.last().content, /^1️⃣=x@0 2️⃣=y@1 \(1\/2\)\n\nPick with 1️⃣–2️⃣, ⬅️ ➡️ to turn the page/);
  h.press('➡️');
  await settle();
  assert.match(h.last().content, /^1️⃣=z@2 \(2\/2\)/);
  h.press('1️⃣');
  assert.equal(await picked, 'z');
  await menu.status('Preparing…');
  assert.equal(h.last().content, 'Preparing…');
  assert.deepEqual(h.last().reactions, []);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(menu.ended, null, 'no timeout while working');
  const ok = menu.confirm('Add it?');
  await settle();
  assert.deepEqual(h.last().reactions, ['✅', '❌']);
  h.press('✅');
  assert.equal(await ok, true);
  await menu.done('Added.');
});

test('plugins get the documented menu members only, not the engine', () => {
  const menu = harness().menus().api.menu();
  assert.deepEqual(Object.keys(menu).sort(), ['ask', 'buttons', 'choose', 'confirm', 'done', 'ended', 'message', 'status']);
  assert.equal(menu.ended, null);
  assert.equal(menu.message, null);
});

test('stopping: the waiting step resolves before the message is tidied', async () => {
  const h = harness({ slowEdits: true });
  const load = newLoad('local/menu-slow');
  const answer = h.menus(load).api.confirm('Slow?');
  await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  beginStop(load, 'the plugin was stopped');
  assert.equal(await answer, false);
  assert.ok(Date.now() - started < 100, 'not after the edit');
});

test("without Manage messages the hint says how to press again; the bot's own reactions don't block a press", async () => {
  const h = harness({ canManage: false });
  const menu = h.menus().api.menu();
  const first = menu.confirm('One?');
  await settle();
  h.press('✅', BOT);
  h.press('✅');
  assert.equal(await first, true);
  const second = menu.buttons('Two?', [{ emoji: '🅱️', label: 'b', value: 2 }]);
  await settle();
  assert.match(h.last().content, /take yours off and add it back/);
  h.press('🅱️');
  assert.equal(await second, 2);
  await menu.done();
});

test('paginate refuses an empty list', async () => {
  await assert.rejects(harness().menus().api.paginate([]), /at least one page/);
});

test("a core prompt answered ✅ stops listening and takes its reactions off at once; its text is the caller's to edit", async () => {
  const h = harness();
  const before = openMenus();
  const caller = {
    client: h.client,
    user: { id: CALLER },
    reply: (t: string | MessageSendOptions) => h.reply(typeof t === 'string' ? { content: t } : t),
  };
  const result = coreConfirm(caller as never, 'Enable it?');
  await settle();
  h.press('✅');
  const { ok } = await result;
  assert.equal(ok, true);
  assert.deepEqual(h.last().reactions, []);
  assert.equal(openMenus(), before);
  assert.match(h.last().content, /^Enable it\?\n\n✅ to go ahead/, 'quiet: not edited');
});
