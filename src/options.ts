import type { GuildChannel, Role } from '@fluxerjs/core';
import { isId, isObject, isOff, isOn } from './checks.js';
import type { Caller } from './context.js';
import type { Command, CommandOption, OptionType } from './plugin.js';
import { code, plain } from './text.js';

/*
 * Typed command options (CommandOption in plugin.ts): the load-time checks, parsing what was typed, and
 * turning each value into what the command gets (a number, a member, a role...).
 *
 * Parsing is positional in declared order, with every option also nameable (`--amount 5`); double quotes
 * group words. A `rest` option takes the remaining text as typed. Phone keyboards turn `--` into `—` and
 * `"` into `“ ”`: parsing accepts those where they can only mean an option name or a quoted value, and
 * reports each as a fix, so the dispatcher can ask, fix or refuse (setting core.punctuation).
 */

const TYPES: OptionType[] = ['string', 'int', 'number', 'bool', 'user', 'member', 'channel', 'role'];
/** Types looked up in the guild the command runs in: a command with one is guild-only. */
const GUILD_TYPES = new Set<OptionType>(['member', 'channel', 'role']);
/** The JS type of a value an option can declare (default, choices). */
const SCALAR: Partial<Record<OptionType, 'string' | 'number' | 'boolean'>> = {
  string: 'string',
  int: 'number',
  number: 'number',
  bool: 'boolean',
};
const NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export const isRequired = (o: CommandOption) => o.required ?? o.default === undefined;

/** Whether a command's options need a guild (member, channel, role). */
export const needsGuild = (options?: readonly CommandOption[]) => !!options?.some((o) => GUILD_TYPES.has(o.type));

/** The usage line from options: `<user> [amount] [reason...]`. */
export const optionsUsage = (options: readonly CommandOption[]) =>
  options.map((o) => (isRequired(o) ? `<${o.name}${o.rest ? '...' : ''}>` : `[${o.name}${o.rest ? '...' : ''}]`)).join(' ');

/** One line per option for !help: "`amount` (int, 1–1000, default 10): How many". */
export function describeOptions(options: readonly CommandOption[]) {
  return options.map((o) => {
    const facts: string[] = [o.type === 'string' && o.rest ? 'text' : o.type];
    if (o.choices) facts.push(`one of ${o.choices.map((c) => code(String(c), 40)).join(', ')}`);
    if (o.min !== undefined || o.max !== undefined) {
      const unit = o.type === 'string' ? ' characters' : '';
      facts.push(
        o.min !== undefined && o.max !== undefined
          ? `${o.min}–${o.max}${unit}`
          : o.min !== undefined
            ? `at least ${o.min}${unit}`
            : `at most ${o.max}${unit}`,
      );
    }
    if (o.default !== undefined) facts.push(`default ${code(String(o.default), 40)}`);
    else if (!isRequired(o)) facts.push('optional');
    return `\`${o.name}\` (${facts.join(', ')})${o.description ? `: ${plain(o.description, 200)}` : ''}`;
  });
}

/** Why `value` isn't allowed by the option's choices or range, or null. Shared by parsing and the load check. */
function outOfRange(o: CommandOption, value: string | number): string | null {
  if (
    o.choices &&
    !o.choices.some((c) => (typeof c === 'string' && typeof value === 'string' ? c.toLowerCase() === value.toLowerCase() : c === value))
  ) {
    return `must be one of ${o.choices.map((c) => code(String(c), 40)).join(', ')}`;
  }
  const n = typeof value === 'string' ? value.length : value;
  const unit = typeof value === 'string' ? ' characters' : '';
  if (o.min !== undefined && o.max !== undefined && (n < o.min || n > o.max)) return `must be ${o.min} to ${o.max}${unit}`;
  if (o.min !== undefined && n < o.min) return `must be at least ${o.min}${unit}`;
  if (o.max !== undefined && n > o.max) return `must be at most ${o.max}${unit}`;
  return null;
}

/**
 * Mistakes in a command's options declaration, for the loader (a plugin with any isn't loaded). Checked
 * for every command, at any depth: "give": option "amount": ...
 */
export function badOptions(list: readonly Command[], parent = ''): string[] {
  return list.flatMap((c) => {
    const path = parent ? `${parent} ${c.name}` : String(c.name);
    const at = (what: string) => `${JSON.stringify(path)}: ${what}`;
    const problems = optionProblems(c).map(at);
    return [...problems, ...badOptions(c.subcommands ?? [], path)];
  });
}

function optionProblems(c: Command): string[] {
  const opts: unknown = c.options;
  if (opts === undefined) return [];
  if (!Array.isArray(opts)) return ['"options" must be a list'];
  const problems: string[] = [];
  if (c.subcommands?.length) problems.push("a command with options can't have subcommands");
  if (!c.run) problems.push('options need a "run"');
  const seen = new Set<string>();
  let optional = false;
  for (const [i, o] of (opts as unknown[]).entries()) {
    if (!isObject(o)) {
      problems.push(`option ${i + 1} must be an object`);
      continue;
    }
    const at = `option ${JSON.stringify(o.name)}`;
    const add = (what: string) => problems.push(`${at}: ${what}`);
    if (typeof o.name !== 'string' || !NAME.test(o.name)) add('names are lower case letters, digits, "-" and "_" (at most 32)');
    else if (seen.has(o.name)) add('used twice');
    else seen.add(o.name);
    if (!TYPES.includes(o.type as OptionType)) {
      add(`"type" must be one of ${TYPES.join(', ')}`);
      continue;
    }
    const opt = o as CommandOption;
    const scalar = SCALAR[opt.type];
    if (o.required !== undefined && typeof o.required !== 'boolean') add('"required" must be true or false');
    if (o.required === true && o.default !== undefined) add('"required" and a "default" contradict each other');
    if (isRequired(opt) && optional) add("a required option can't follow an optional one");
    if (!isRequired(opt)) optional = true;
    if (o.rest !== undefined && o.rest !== false) {
      if (o.rest !== true) add('"rest" must be true or false');
      if (i !== opts.length - 1) add('only the last option can be "rest"');
      if (opt.type !== 'string') add('"rest" is for string options');
    }
    const fits = (v: unknown) =>
      typeof v === scalar && (opt.type !== 'int' || Number.isInteger(v)) && (scalar !== 'number' || Number.isFinite(v));
    if (o.choices !== undefined) {
      if (scalar !== 'string' && scalar !== 'number') add('"choices" are for string, int and number options');
      else if (!Array.isArray(o.choices) || !o.choices.length || !o.choices.every(fits))
        add(`"choices" must be a list of ${opt.type} values`);
    }
    for (const bound of ['min', 'max'] as const) {
      if (o[bound] === undefined) continue;
      if (scalar !== 'string' && scalar !== 'number') add(`"${bound}" is for string, int and number options`);
      else if (typeof o[bound] !== 'number' || !Number.isFinite(o[bound])) add(`"${bound}" must be a number`);
    }
    if (typeof o.min === 'number' && typeof o.max === 'number' && o.min > o.max) add('"min" is larger than "max"');
    if (o.default !== undefined) {
      if (!scalar) add(`a ${opt.type} option can't have a "default"`);
      else if (!fits(o.default)) add(`"default" must be a ${opt.type}`);
      else if (typeof o.default !== 'boolean') {
        const why = outOfRange(opt, o.default as string | number);
        if (why) add(`"default" ${why}`);
      }
    }
    if (o.description !== undefined && typeof o.description !== 'string') add('"description" must be text');
  }
  return problems;
}

/** A replacement in the typed text: phone punctuation, as it should have been typed. */
export type Fix = { start: number; end: number; text: string; kind: 'dash' | 'quote' };

type Token = { value: string; quoted: boolean; start: number; fixes: Fix[] };

/** Split on whitespace; "double quotes" (or “curly” ones, reported as fixes) group words. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      i++;
      continue;
    }
    const open = text[i];
    if (open === '"' || open === '“') {
      const close = text.indexOf(open === '"' ? '"' : '”', i + 1);
      if (close !== -1) {
        const fixes: Fix[] =
          open === '“'
            ? [
                { start: i, end: i + 1, text: '"', kind: 'quote' },
                { start: close, end: close + 1, text: '"', kind: 'quote' },
              ]
            : [];
        tokens.push({ value: text.slice(i + 1, close), quoted: true, start: i, fixes });
        i = close + 1;
        continue;
      }
    }
    let j = i;
    while (j < text.length && !/\s/.test(text[j]!)) j++;
    tokens.push({ value: text.slice(i, j), quoted: false, start: i, fixes: [] });
    i = j;
  }
  return tokens;
}

export type ParseResult = { ok: true; raw: Map<string, string | boolean>; fixes: Fix[] } | { ok: false; error: string };

/**
 * Parse `text` (what follows the command) against `options`: each option's text as typed (or `true` for a
 * bool named alone). `fixes`: the phone punctuation it read through, to ask about, apply or refuse.
 */
export function parseOptions(options: readonly CommandOption[], text: string): ParseResult {
  const tokens = tokenize(text);
  const raw = new Map<string, string | boolean>();
  const fixes: Fix[] = [];
  const fail = (error: string) => ({ ok: false as const, error });
  const done = () => ({ ok: true as const, raw, fixes });
  const byName = new Map(options.map((o) => [o.name, o]));

  /** `--name` (or a phone dash before a declared name): the option, or the unknown name. */
  const named = (t: Token | undefined) => {
    if (!t || t.quoted) return null;
    const m = /^(--|[—–])(\S+)$/.exec(t.value);
    if (!m) return null;
    const option = byName.get(m[2]!.toLowerCase());
    if (m[1] !== '--') return option ? { option, fix: { start: t.start, end: t.start + 1, text: '--', kind: 'dash' as const } } : null;
    return option ? { option } : { unknown: m[2]! };
  };

  let next = 0; // the next positional option
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const n = named(t);
    if (n && 'unknown' in n) return fail(`there's no option ${code(`--${n.unknown}`)}`);
    if (n) {
      const o = n.option;
      if (raw.has(o.name)) return fail(`${code(o.name)} is given twice`);
      if (n.fix) fixes.push(n.fix);
      const value = tokens[i + 1];
      if (o.rest) {
        if (!value) return fail(`${code(`--${o.name}`)} needs a value`);
        raw.set(o.name, text.slice(value.start).trimEnd());
        return done();
      }
      // A named bool never takes a value: `--dry` is true, and the next word is the next positional option.
      if (o.type === 'bool') {
        raw.set(o.name, true);
        continue;
      }
      if (!value || named(value)) return fail(`${code(`--${o.name}`)} needs a value`);
      raw.set(o.name, value.value);
      fixes.push(...value.fixes);
      i++;
      continue;
    }
    while (next < options.length && raw.has(options[next]!.name)) next++;
    const o = options[next];
    if (!o) return fail('too many arguments');
    if (o.rest) {
      raw.set(o.name, text.slice(t.start).trimEnd());
      return done();
    }
    raw.set(o.name, t.value);
    fixes.push(...t.fixes);
    next++;
  }
  return done();
}

/** `text` with the fixes applied: the command as it should have been typed. */
export function applyFixes(text: string, fixes: readonly Fix[]) {
  let out = text;
  for (const f of [...fixes].sort((a, b) => b.start - a.start)) out = out.slice(0, f.start) + f.text + out.slice(f.end);
  return out;
}

/** What turning text into values needs from the run: who's asking and where. */
type Where = Pick<Caller, 'client' | 'guild'>;

export type ResolveResult = { ok: true; values: Record<string, unknown> } | { ok: false; error: string };

/** Turn parsed text into values, looking up users, members, channels and roles. */
export async function resolveOptions(
  options: readonly CommandOption[],
  raw: Map<string, string | boolean>,
  where: Where,
): Promise<ResolveResult> {
  const values: Record<string, unknown> = {};
  for (const o of options) {
    const text = raw.get(o.name);
    // An empty value ("") counts as not given.
    if (text === '' && isRequired(o)) return { ok: false, error: `${code(o.name)} is empty` };
    if (text === undefined || text === '') {
      if (isRequired(o)) return { ok: false, error: `${code(o.name)} is missing` };
      values[o.name] = o.default;
      continue;
    }
    const value = await toValue(o, text, where);
    if (value instanceof Failed) return { ok: false, error: value.error };
    values[o.name] = value;
  }
  return { ok: true, values };
}

/** A value that couldn't be made (a class, so no looked-up object is mistaken for one). */
class Failed {
  constructor(readonly error: string) {}
}
const failed = (error: string) => new Failed(error);

async function toValue(o: CommandOption, text: string | boolean, where: Where): Promise<unknown> {
  const name = code(o.name);
  if (text === true) return true; // a bool named alone
  if (text === false) return false;
  const shown = code(text, 100);
  switch (o.type) {
    case 'string': {
      const choice = o.choices?.find((c) => String(c).toLowerCase() === text.toLowerCase());
      const why = outOfRange(o, text);
      return why ? failed(`${name} ${why}`) : (choice ?? text);
    }
    case 'int':
    case 'number': {
      const ok = o.type === 'int' ? /^[-+]?\d+$/.test(text) : /^[-+]?(\d+\.?\d*|\.\d+)$/.test(text);
      const n = Number(text);
      if (!ok || !Number.isFinite(n) || (o.type === 'int' && !Number.isSafeInteger(n)))
        return failed(`${name} must be ${o.type === 'int' ? 'a whole number' : 'a number'}, not ${shown}`);
      const why = outOfRange(o, n);
      return why ? failed(`${name} ${why}`) : n;
    }
    case 'bool':
      if (isOn(text)) return true;
      if (isOff(text)) return false;
      return failed(`${name} must be yes or no, not ${shown}`);
    case 'user': {
      const id = /^<@!?(\d+)>$/.exec(text)?.[1] ?? (isId(text) ? text : null);
      // A cached user can be incomplete (fluxer.js 3.5: `flags` null, no partial marker): fetch a full one.
      let user = id ? await where.client.users.resolve(id).catch(() => null) : null;
      if (id && user && user.flags === null) user = await where.client.users.fetch(id).catch(() => null);
      return user ?? failed(`couldn't find a user ${shown}`);
    }
    case 'member': {
      const guild = await where.guild();
      const id = /^<@!?(\d+)>$/.exec(text)?.[1] ?? (isId(text) ? text : null);
      const member = guild && id ? await guild.members.resolve(id).catch(() => null) : null;
      return member ?? failed(`couldn't find a member ${shown}`);
    }
    case 'channel': {
      const guild = await where.guild();
      if (!guild) return failed(`couldn't find a channel ${shown}`);
      const id = /^<#(\d+)>$/.exec(text)?.[1] ?? (isId(text) ? text : null);
      const wanted = id ? (c: GuildChannel) => c.id === id : (c: GuildChannel) => c.name === text.replace(/^#/, '');
      const found = await inGuild([...guild.channels.values()], () => guild.fetchChannels(), wanted);
      return pick(found, 'channel', shown, (c) => `#${c.name ?? c.id}`);
    }
    case 'role': {
      const guild = await where.guild();
      if (!guild) return failed(`couldn't find a role ${shown}`);
      const id = /^<@&(\d+)>$/.exec(text)?.[1] ?? (isId(text) ? text : null);
      const lower = text.replace(/^@/, '').toLowerCase();
      const wanted = id ? (r: Role) => r.id === id : (r: Role) => r.name.toLowerCase() === lower;
      const found = await inGuild([...guild.roles.values()], () => guild.fetchRoles(), wanted);
      return pick(found, 'role', shown, (r) => `@${r.name}`);
    }
  }
}

/**
 * The guild's items matching `wanted`: from the cache, else fetched (the cache may not hold them all).
 * Only this guild's items are searched, so an ID from another guild isn't found.
 */
async function inGuild<T>(cached: T[], fetch: () => Promise<T[]>, wanted: (item: T) => boolean) {
  const hits = cached.filter(wanted);
  if (hits.length) return hits;
  return (await fetch().catch(() => [] as T[])).filter(wanted);
}

/** The single match; none or several is an error naming them (several: listed, with IDs). */
function pick<T extends { id: string }>(found: T[], what: string, shown: string, label: (item: T) => string): T | Failed {
  if (found.length === 1) return found[0]!;
  if (!found.length) return failed(`couldn't find a ${what} ${shown}`);
  const listed = found.slice(0, 5).map((f) => `${code(label(f), 60)} (${f.id})`);
  return failed(`${shown} matches ${found.length} ${what}s: ${listed.join(', ')}${found.length > 5 ? ', …' : ''}. Use its ID.`);
}
