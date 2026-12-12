import { type Client, EmbedBuilder, Events, type Message, type MessageSendOptions } from '@fluxerjs/core';
import { asCore, coreSignal, type PluginLoad, runAs } from './guard.js';
import type { ChooseOptions, Menu, MenuAskOptions, MenuButton, MenuContent, MenuEnd, MenuOptions, PageSource } from './plugin.js';
import { isMissingPermissionsError } from './permissions.js';
import { sameEmoji } from './reactions.js';

/*
 * Menus: one message, owned by whoever may answer it, driven by reactions. A menu goes through steps
 * (confirm, buttons, choose, ask), each editing the same message. The bot never reads an ordinary chat
 * message as an answer: `ask` takes a reply to the menu's message, nothing else.
 *
 * The reaction and reply listeners are the core's, attached once per client (outside any plugin, so no
 * plugin's stop takes them off), and route events to the open menu by message ID. A plugin's menus end
 * as soon as its load starts stopping; the core's at shutdown. Callbacks (render, validate) run as the
 * plugin that opened the menu.
 */

const YES = '✅';
const CANCEL = '❌';
const PREV = '⬅️';
const NEXT = '➡️';
const NUMBERS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

export const DEFAULT_TIMEOUT = 120_000;
/** The longest a plugin's menu may wait between answers. A command waiting on one counts as running. */
export const MAX_TIMEOUT = 15 * 60_000;

/** Idle time for a hint: "2m", "45s", "6h". */
export function waitText(ms: number) {
  if (ms >= 3_600_000) return `${Math.round(ms / 3_600_000)}h`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** `fn()` as a promise: a synchronous throw becomes a rejection. */
const attempt = <T>(fn: () => Promise<T>) => Promise.resolve().then(fn);

const END_LINES: Record<MenuEnd, string | null> = {
  done: null,
  cancelled: '❌ Cancelled.',
  timeout: '⏱️ Timed out.',
  stopped: null, // from the reason: "Closed: the plugin was stopped."
  unusable: "I can't add reactions here, so this can't be answered.",
};

/** What a menu shows, without its hint line. */
type View = { content: string; embeds: NonNullable<MessageSendOptions['embeds']> };
const viewOf = (content: MenuContent): View =>
  typeof content === 'string' ? { content, embeds: [] } : { content: content.content ?? '', embeds: content.embeds ?? [] };
const compose = (view: View, line: string | null): MessageSendOptions => ({
  content: [view.content, line].filter(Boolean).join('\n\n'),
  embeds: view.embeds,
});

type Step = {
  emojis: string[];
  hint: string | null;
  /** Arrows on this step also count when the caller takes theirs off (when the bot can't do it for them). */
  pageable: boolean;
  press?: (emoji: string) => void | Promise<void>;
  reply?: (text: string) => void | Promise<void>;
  empty: unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export type EngineOptions = {
  /** The client whose events answer it (else the message's). */
  client?: Client;
  /** Posts the menu's first message (a reply, a channel message, a DM). */
  send: (content: MessageSendOptions) => Promise<Message>;
  /** Whose reactions and replies count. */
  mayAnswer: (userId: string) => boolean | Promise<boolean>;
  /** Idle time: ends the menu when nothing counted for this long. */
  timeout?: number;
  /** The plugin load it belongs to (callbacks run as it; it ends when the load starts stopping). None: the core. */
  owner?: PluginLoad;
  /** A reply starting with these is a command, not an answer. */
  prefix?: string;
  botId?: string;
  /** Core prompts whose caller edits the message right after: an answer only clears the reactions. */
  quiet?: boolean;
};

/** Where events go: the open menus, by message ID. */
const open = new Map<string, Engine>();
const attached = new WeakSet<object>();

type Reaction = { messageId: string; userId: string; emoji: { name: string | null } };

/** Route `client`'s reaction and reply events to open menus. Once per client; called at startup, and by any menu. */
export function attachMenus(client: Client) {
  if (attached.has(client)) return;
  attached.add(client);
  // As the core: attached lazily from inside a plugin's command, it would otherwise count as that plugin's.
  asCore(() => {
    const press = (removed: boolean) => (p: Reaction) => void open.get(p.messageId)?.press(p.userId, p.emoji.name, removed);
    client.on(Events.MessageReactionAdd, press(false));
    client.on(Events.MessageReactionRemove, press(true));
    client.on(Events.MessageReactionAddMany, (p: { messageId: string; reactions: Omit<Reaction, 'messageId'>[] }) => {
      const menu = open.get(p.messageId);
      for (const r of p.reactions) void menu?.press(r.userId, r.emoji.name, false);
    });
    client.on(Events.MessageCreate, (m: Message) => {
      const to = m.messageReference?.messageId;
      if (to) void open.get(to)?.replied(m);
    });
  });
}

/** For tests: the number of menus listening. */
export const openMenus = () => open.size;

export class Engine implements Menu {
  message: Message | null = null;
  ended: MenuEnd | null = null;
  /** Who gave the last answer that counted. */
  answeredBy: string | null = null;
  private view: View = { content: '', embeds: [] };
  private hint: string | null = null;
  private shownReactions: string[] = [];
  private step: Step | null = null;
  private busy = false;
  private timer: NodeJS.Timeout | undefined;
  /** Whether the bot may remove others' reactions (Manage messages): unknown until tried. */
  private manage: boolean | null = null;
  /** Removals the bot caused (tidying a press): their events aren't presses. */
  private expected = new Set<string>();
  private unhook = () => {};
  /** A paged list: nothing waits for it. */
  private background = false;
  readonly timeout: number;

  constructor(private readonly opts: EngineOptions) {
    this.timeout = opts.timeout ?? DEFAULT_TIMEOUT;
  }

  private call<T>(fn: () => T): T {
    return this.opts.owner ? runAs(this.opts.owner, fn) : fn();
  }

  // --- Steps ---

  confirm(content: MenuContent) {
    return this.begin<boolean>(false, {
      view: viewOf(content),
      emojis: [YES, CANCEL],
      hint: `${YES} to go ahead, ${CANCEL} to cancel (${waitText(this.timeout)}).`,
      press: (e, finish) => {
        if (sameEmoji(e, YES)) finish(true);
      },
    });
  }

  buttons<V>(content: MenuContent, buttons: readonly MenuButton<V>[]) {
    if (!buttons.length) throw new Error('menu.buttons needs at least one button');
    return this.begin<V | null>(null, {
      view: viewOf(content),
      emojis: [...buttons.map((b) => b.emoji), CANCEL],
      hint: `${[...buttons.map((b) => `${b.emoji} ${b.label}`), `${CANCEL} cancel`].join(' · ')} (${waitText(this.timeout)})`,
      press: (e, finish) => {
        const button = buttons.find((b) => sameEmoji(e, b.emoji));
        if (button) finish(button.value);
      },
    });
  }

  async choose<T>(items: readonly T[], options: ChooseOptions<T>) {
    if (!items.length) throw new Error('menu.choose needs at least one item');
    const size = Math.min(Math.max(Math.trunc(options.pageSize ?? 5), 1), 10);
    const pages = Math.ceil(items.length / size);
    let page = Math.min(Math.max(Math.trunc(options.start ?? 0), 0), pages - 1);
    const numbers = NUMBERS.slice(0, Math.min(size, items.length));
    if (!options.render && !options.page) throw new Error('menu.choose needs `render` or `page`');
    const render = (p: number): View => {
      const entries = items.slice(p * size, (p + 1) * size).map((item, i) => ({ item, index: p * size + i, emoji: numbers[i]! }));
      if (options.page) return viewOf(options.page(entries, p, pages));
      const lines = entries.map((e) => `${e.emoji} ${options.render!(e.item, e.index)}`);
      const embed = new EmbedBuilder().setDescription(lines.join('\n'));
      if (options.title) embed.setTitle(options.title);
      if (pages > 1) embed.setFooter({ text: `Page ${p + 1}/${pages}` });
      return { content: '', embeds: [embed] };
    };
    const span = numbers.length > 1 ? `${numbers[0]}–${numbers.at(-1)}` : numbers[0];
    return this.begin<T | null>(null, {
      view: this.call(() => render(page)),
      emojis: [...numbers, ...(pages > 1 ? [PREV, NEXT] : []), CANCEL],
      hint: `Pick with ${span}${pages > 1 ? `, ${PREV} ${NEXT} to turn the page` : ''}, ${CANCEL} to cancel (${waitText(this.timeout)}).`,
      pageable: pages > 1,
      press: async (e, finish) => {
        const step = sameEmoji(e, NEXT) ? 1 : sameEmoji(e, PREV) ? -1 : 0;
        if (step) {
          page = (page + step + pages) % pages;
          return this.show(this.call(() => render(page)));
        }
        const slot = numbers.findIndex((n) => sameEmoji(e, n));
        const index = page * size + slot;
        if (slot >= 0 && index < items.length) finish(items[index] as T);
      },
    });
  }

  ask(content: MenuContent, options: MenuAskOptions = {}) {
    const view = viewOf(content);
    return this.begin<string | null>(null, {
      view,
      emojis: [CANCEL],
      hint: `Reply to this message to answer, or ${CANCEL} to cancel (${waitText(this.timeout)}).`,
      reply: async (text, finish) => {
        if (!text && !options.validate) return;
        const problem = options.validate ? await this.call(() => options.validate!(text)) : undefined;
        if (problem) return this.show({ content: [problem, view.content].filter(Boolean).join('\n\n'), embeds: view.embeds });
        finish(text);
      },
    });
  }

  /** Page through `source` until the idle timeout; never resolves an answer (the caller doesn't wait for it). */
  async pages(source: PageSource, { start = 0, line }: { start?: number; line?: (page: number, count: number) => string | null } = {}) {
    const list = 'count' in source ? null : (source as readonly MenuContent[]);
    const lazy = source as Exclude<PageSource, readonly MenuContent[]>;
    const count = list ? list.length : lazy.count;
    if (count < 1) throw new Error('paginate needs at least one page');
    const at = (p: number): View => viewOf(this.call(() => (list ? list[p]! : lazy.render(p))));
    let page = Math.min(Math.max(Math.trunc(start), 0), Math.max(count - 1, 0));
    const hint = (p: number) => (line ? line(p, count) : count > 1 ? `Page ${p + 1}/${count} · ${PREV} ${NEXT} to turn the page` : null);
    if (count < 2) {
      this.message = await this.opts.send(compose(at(page), hint(page)));
      this.ended = 'done';
      return this.message;
    }
    this.background = true;
    void this.begin<null>(null, {
      view: at(page),
      emojis: [PREV, NEXT],
      hint: hint(page),
      pageable: true,
      press: async (e) => {
        page = (page + (sameEmoji(e, NEXT) ? 1 : -1) + count) % count;
        this.hint = hint(page);
        await this.show(at(page));
      },
    }).catch(() => {});
    await this.posted;
    if (this.failure) throw this.failure;
    // Ended by the timeout: no hint about arrows that are gone.
    this.endLine = () => (line ? line(page, count) : `Page ${page + 1}/${count}`);
    return this.message;
  }

  async status(content: MenuContent) {
    if (this.ended) return;
    if (this.step) throw new Error('a menu step is waiting: await it before showing a status');
    clearTimeout(this.timer); // nothing to answer: the idle time starts again at the next step
    this.hint = null;
    if (!this.message) return void (this.view = viewOf(content)); // shown by the first step
    await this.message.edit(compose(viewOf(content), null));
    this.view = viewOf(content);
    await this.setReactions([]);
  }

  async done(content?: MenuContent) {
    if (this.ended) return;
    if (content !== undefined) this.view = viewOf(content);
    await this.end('done');
  }

  // --- Machinery ---

  private posted: Promise<void> = Promise.resolve();
  private failure: unknown;
  private lastLine: string | null = null;
  private endLine: (() => string | null) | null = null;

  private begin<T>(
    empty: T,
    def: {
      view: View;
      emojis: string[];
      hint: string | null;
      pageable?: boolean;
      press?: (emoji: string, finish: (value: T) => void) => void | Promise<void>;
      reply?: (text: string, finish: (value: T) => void) => void | Promise<void>;
    },
  ): Promise<T> {
    if (this.ended) return Promise.resolve(empty);
    if (this.step) throw new Error('a menu step is already waiting: await it before starting another');
    return new Promise<T>((resolve, reject) => {
      const finish = (value: T) => {
        if (this.step !== step) return;
        this.step = null;
        resolve(value);
      };
      const step: Step = {
        emojis: def.emojis,
        hint: def.hint,
        pageable: def.pageable ?? false,
        press: def.press && ((e) => def.press!(e, finish)),
        reply: def.reply && ((t) => def.reply!(t, finish)),
        empty,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      this.step = step;
      this.hint = def.hint;
      this.restartTimer();
      this.posted = this.present(def.view, def.emojis).catch((error) => this.fail(error));
    });
  }

  /** Show `view` with the step's hint, and its reactions. */
  private async present(view: View, emojis: string[]) {
    this.view = view;
    if (!this.message) {
      this.hookStop();
      // A plugin already stopping: nothing posted. A core prompt at shutdown still posts (its caller edits
      // it), showing why it closed.
      if (this.ended && this.opts.owner) return;
      const message = await this.opts.send(compose(view, this.hintLine()));
      this.message = message;
      const client = this.opts.client ?? (message.client as Client | undefined);
      if (client) attachMenus(client);
      // Stopped while posting: show why, and listen to nothing.
      if (this.ended) return void (await message.edit(compose(view, this.lastLine)).catch(() => {}));
      open.set(message.id, this);
    } else {
      await this.message.edit(compose(view, this.hintLine()));
    }
    const knew = this.manage;
    await this.setReactions(emojis);
    // Found out just now that presses can't be taken off: say how to press again.
    if (knew !== false && this.manage === false && this.step?.emojis === emojis) await this.show(this.view);
  }

  /** Edit the content only (a page turn, a rejected answer): same reactions. */
  private async show(view: View) {
    this.view = view;
    if (this.message && !this.ended) await this.message.edit(compose(view, this.hintLine()));
  }

  /** The step's hint, plus how to press again when the bot can't take presses off (no Manage messages). */
  private hintLine() {
    if (!this.hint || this.manage !== false || this.background) return this.hint;
    return `${this.hint}\nTo press a reaction again, take yours off and add it back.`;
  }

  private async setReactions(emojis: string[]) {
    const message = this.message!;
    const current = this.shownReactions;
    if (current.length === emojis.length && current.every((e, i) => e === emojis[i])) return;
    if (current.some((e) => !emojis.includes(e))) {
      // Manage messages: clear everything (the caller's stale presses too), then add in order.
      if (this.manage !== false) {
        try {
          await message.removeAllReactions();
          this.manage = true;
          this.shownReactions = [];
        } catch (error) {
          if (isMissingPermissionsError(error)) this.manage = false;
        }
      }
      // Without it (or it failed): the bot can always take its own off.
      if (this.shownReactions.length) {
        for (const e of current.filter((e) => !emojis.includes(e))) await attempt(() => message.removeReaction(e)).catch(() => {});
        this.shownReactions = current.filter((e) => emojis.includes(e));
      }
    }
    for (const e of emojis) {
      if (this.shownReactions.includes(e)) continue;
      if (this.ended || this.step?.emojis !== emojis) return; // moved on while reacting
      try {
        await message.react(e);
      } catch {
        return void (await this.end('unusable'));
      }
      this.shownReactions.push(e);
    }
  }

  private restartTimer() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.end('timeout'), this.timeout);
    // A paged list nobody waits for doesn't keep the process up; a step does (a command is waiting on it).
    if (this.background) this.timer.unref?.();
  }

  /** End when the plugin starts stopping, or at shutdown (the core's menus). */
  private hookStop() {
    const { owner } = this.opts;
    const signals = owner ? [owner.signal, owner.winding.signal] : [coreSignal()];
    const stop = (signal: AbortSignal) => () => {
      const why = (signal.reason as Error | undefined)?.message ?? 'the plugin was stopped';
      void this.end('stopped', `Closed: ${why}.`);
    };
    const hooks = signals.map((signal) => [signal, stop(signal)] as const);
    for (const [signal, fn] of hooks) {
      if (signal.aborted) return void fn();
      signal.addEventListener('abort', fn, { once: true });
    }
    this.unhook = () => {
      for (const [signal, fn] of hooks) signal.removeEventListener('abort', fn);
    };
  }

  private async allowed(userId: string) {
    if (userId === (this.opts.botId ?? this.message?.author?.id)) return false;
    return Promise.resolve()
      .then(() => this.opts.mayAnswer(userId))
      .catch(() => false);
  }

  /** A reaction on the menu's message (routed by attachMenus). */
  async press(userId: string, emoji: string | null, removed: boolean) {
    const step = this.step;
    if (this.ended || !step || !emoji) return;
    const key = `${userId}:${emoji.replace(/️/g, '')}`;
    if (removed) {
      if (this.expected.delete(key)) return; // the bot tidied it
      if (!step.pageable || !(sameEmoji(emoji, PREV) || sameEmoji(emoji, NEXT))) return;
    }
    if (!step.emojis.some((e) => sameEmoji(emoji, e))) return;
    if (userId === (this.opts.botId ?? this.message?.author?.id)) return; // its own reactions arriving
    if (this.busy) return;
    this.busy = true;
    try {
      if (!(await this.allowed(userId))) return;
      if (this.ended || this.step !== step) return;
      if (!removed) this.tidy(userId, emoji, key);
      this.answeredBy = userId;
      this.restartTimer();
      if (sameEmoji(emoji, CANCEL)) return void (await this.end('cancelled'));
      await step.press?.(emoji);
    } catch (error) {
      await this.fail(error);
    } finally {
      this.busy = false;
    }
  }

  /** Take the caller's press off, so the same reaction can be pressed again (needs Manage messages). */
  private tidy(userId: string, emoji: string, key: string) {
    if (this.manage === false || !this.message) return;
    this.expected.add(key);
    const message = this.message;
    attempt(() => message.removeReaction(emoji, userId)).then(
      () => void (this.manage = true),
      (error) => {
        this.expected.delete(key);
        // Only a refusal means no Manage messages: a reaction already taken off fails too.
        if (isMissingPermissionsError(error)) {
          this.manage = false;
          if (this.step) void this.show(this.view).catch(() => {});
        }
      },
    );
  }

  /** A reply to the menu's message (routed by attachMenus). Only `ask` takes one. */
  async replied(m: Message) {
    const step = this.step;
    if (this.ended || !step?.reply || m.author.bot) return;
    const text = m.content.trim();
    const botId = this.opts.botId ?? this.message?.author?.id;
    if (this.opts.prefix && text.startsWith(this.opts.prefix)) return; // a command
    if (botId && new RegExp(`^<@!?${botId}>`).test(text)) return;
    if (m.author.id === botId) return;
    if (this.busy) return;
    this.busy = true;
    try {
      if (!(await this.allowed(m.author.id))) return;
      if (this.ended || this.step !== step) return;
      this.answeredBy = m.author.id;
      this.restartTimer();
      await step.reply(text);
    } catch (error) {
      await this.fail(error);
    } finally {
      this.busy = false;
    }
  }

  /** A callback threw, or the message couldn't be posted: the step rejects with it, and the menu ends. */
  private async fail(error: unknown) {
    this.failure ??= error;
    const step = this.step;
    this.step = null;
    await this.end('cancelled', this.message ? 'Closed: something went wrong.' : null).catch(() => {});
    step?.reject(error);
  }

  /** End the menu: no more listening, reactions cleared, the end shown; a waiting step gets its empty value. */
  async end(reason: MenuEnd, line: string | null = END_LINES[reason]) {
    if (this.ended) return;
    this.ended = reason;
    this.lastLine = line;
    clearTimeout(this.timer);
    this.unhook();
    const message = this.message;
    if (message) open.delete(message.id);
    const step = this.step;
    this.step = null;
    // Stopping: the command gets its empty value now, so it can finish within the stop's time; the
    // message is tidied after. Otherwise after (the core's callers edit the prompt right after an answer).
    if (reason === 'stopped') step?.resolve(step.empty);
    if (message) {
      const shown = this.endLine && reason !== 'stopped' && reason !== 'unusable' ? this.endLine() : line;
      const quiet = this.opts.quiet && (reason === 'done' || reason === 'cancelled' || reason === 'timeout');
      await this.clearReactions(message);
      if (!quiet) await message.edit(compose(this.view, shown)).catch(() => {});
    }
    if (reason !== 'stopped') step?.resolve(step.empty);
  }

  private async clearReactions(message: Message) {
    if (this.manage !== false) {
      try {
        await message.removeAllReactions();
        return;
      } catch (error) {
        if (isMissingPermissionsError(error)) this.manage = false;
      }
    }
    for (const e of this.shownReactions) await attempt(() => message.removeReaction(e)).catch(() => {});
  }
}

/** What a plugin holds: the documented members only, not the engine (whatever is reachable gets used). */
function facade(engine: Engine): Menu {
  return {
    get message() {
      return engine.message;
    },
    get ended() {
      return engine.ended;
    },
    confirm: (content) => engine.confirm(content),
    buttons: (content, buttons) => engine.buttons(content, buttons),
    choose: (items, options) => engine.choose(items, options),
    ask: (content, options) => engine.ask(content, options),
    status: (content) => engine.status(content),
    done: (content) => engine.done(content),
  };
}

/** Clamp a plugin's idle timeout. */
const idle = (o?: MenuOptions) => Math.min(Math.max(o?.timeout ?? DEFAULT_TIMEOUT, 1_000), MAX_TIMEOUT);

/** What a command needs to open menus for its caller. */
export type MenuCaller = {
  client: Client;
  userId: string;
  reply: (content: MessageSendOptions) => Promise<Message>;
  prefix: string;
  botId?: string;
};

/**
 * A command run's menu functions (ctx.menu, confirm, choose, ask, paginate), and `close()` for when the
 * run ends: a step menu still open then has nobody waiting for it, so it's ended (content kept). Paged
 * lists carry on in the background until their timeout.
 */
export function menusFor(caller: MenuCaller, owner: PluginLoad | undefined) {
  const opened = new Set<Engine>();
  const make = (o?: MenuOptions) => {
    const engine = new Engine({
      client: caller.client,
      send: caller.reply,
      mayAnswer: (id) => id === caller.userId,
      timeout: idle(o),
      owner,
      prefix: caller.prefix,
      botId: caller.botId,
    });
    opened.add(engine);
    return engine;
  };
  return {
    api: {
      menu: (o?: MenuOptions): Menu => facade(make(o)),
      confirm: async (content: MenuContent, o?: MenuOptions) => {
        const m = make(o);
        const ok = await m.confirm(content);
        if (ok) await m.end('done', `${YES} Confirmed.`);
        return ok;
      },
      choose: async <T>(items: readonly T[], o: ChooseOptions<T> & MenuOptions) => {
        const m = make(o);
        const picked = await m.choose(items, o);
        if (picked !== null) await m.end('done', null);
        return picked;
      },
      ask: async (content: MenuContent, o?: MenuAskOptions & MenuOptions) => {
        const m = make(o);
        const answer = await m.ask(content, o);
        if (answer !== null) await m.end('done', null);
        return answer;
      },
      paginate: (pages: PageSource, o?: MenuOptions & { start?: number }) => {
        const engine = new Engine({
          send: caller.reply,
          mayAnswer: (id) => id === caller.userId,
          timeout: idle(o),
          owner,
          botId: caller.botId,
        });
        return engine.pages(pages, { start: o?.start });
      },
    },
    /** The run ended: end its step menus still open. */
    close: () => {
      for (const m of opened) if (!m.ended) void m.end('done');
    },
  };
}
