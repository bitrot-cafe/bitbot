import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Command, CommandOption, OptionsOf } from '../src/plugin.js';
import { applyFixes, badOptions, describeOptions, needsGuild, optionsUsage, parseOptions, resolveOptions } from '../src/options.js';

const give: CommandOption[] = [
  { name: 'user', type: 'user', description: 'Who gets them' },
  { name: 'amount', type: 'int', min: 1, max: 1000, default: 10 },
  { name: 'reason', type: 'string', rest: true, required: false },
];
const flags: CommandOption[] = [
  { name: 'text', type: 'string' },
  { name: 'dry', type: 'bool', default: false },
  { name: 'tag', type: 'string', required: false },
];

/** The text each option got (parse only), or the error. */
const parse = (options: CommandOption[], text: string) => {
  const r = parseOptions(options, text);
  return r.ok ? Object.fromEntries(r.raw) : r.error;
};

test('positional in declared order; quotes group words; excess words refused', () => {
  assert.deepEqual(parse(flags, 'hello'), { text: 'hello' });
  assert.deepEqual(parse(flags, '"hello there" yes x'), { text: 'hello there', dry: 'yes', tag: 'x' });
  assert.match(parse(flags, 'a yes b c') as string, /too many arguments/);
  // An unclosed quote is just a character.
  assert.deepEqual(parse(flags, '"hello'), { text: '"hello' });
});

test('named options: anywhere before a rest value; a bool alone is true; skip an optional by naming a later one', () => {
  assert.deepEqual(parse(flags, '--dry hello'), { dry: true, text: 'hello' });
  // A named bool never takes a value: the next word is the next positional option.
  assert.deepEqual(parse(flags, 'hello --dry no'), { text: 'hello', dry: true, tag: 'no' });
  assert.deepEqual(parse(flags, '--dry 0'), { dry: true, text: '0' });
  assert.deepEqual(parse(flags, 'hello --tag x'), { text: 'hello', tag: 'x' });
  assert.deepEqual(parse(flags, '--TAG x hello'), { tag: 'x', text: 'hello' });
  assert.deepEqual(parse(give, '@bob --reason thanks a lot'), { user: '@bob', reason: 'thanks a lot' });
  assert.match(parse(flags, 'hello --nope') as string, /no option `--nope`/);
  assert.match(parse(flags, 'hello --tag') as string, /`--tag` needs a value/);
  assert.match(parse(flags, '--tag --dry hello') as string, /`--tag` needs a value/);
  assert.match(parse(flags, 'hello --tag a --tag b') as string, /given twice/);
  // A literal value starting with -- is quoted.
  assert.deepEqual(parse(flags, '"--dry"'), { text: '--dry' });
});

test('rest: the remaining text as typed, --x and quotes included', () => {
  assert.deepEqual(parse(give, '@bob 5 thanks  "for"   --dry it'), { user: '@bob', amount: '5', reason: 'thanks  "for"   --dry it' });
  assert.deepEqual(parse(give, '@bob 5'), { user: '@bob', amount: '5' });
});

test('phone punctuation: dashes before a declared name and curly quotes are fixes; elsewhere they are text', () => {
  const r = parseOptions(flags, '“hello there” —dry –tag x');
  assert.ok(r.ok);
  assert.deepEqual(Object.fromEntries(r.raw), { text: 'hello there', dry: true, tag: 'x' });
  assert.equal(applyFixes('“hello there” —dry –tag x', r.fixes), '"hello there" --dry --tag x');
  assert.deepEqual(new Set(r.fixes.map((f) => f.kind)), new Set(['dash', 'quote']));
  // Not an option name: an ordinary word.
  const word = parseOptions(flags, '—hello');
  assert.ok(word.ok && !word.fixes.length && word.raw.get('text') === '—hello');
  // Inside a rest value: text, not a fix (the silent case: "hello —dry" would post as written).
  const announce: CommandOption[] = [
    { name: 'dry', type: 'bool', default: false },
    { name: 'text', type: 'string', rest: true },
  ];
  const rest = parseOptions(announce, 'yes hello —dry “quoted”');
  assert.ok(rest.ok && !rest.fixes.length && rest.raw.get('text') === 'hello —dry “quoted”');
  // Named before the rest: a fix.
  const before = parseOptions(announce, '—dry hello');
  assert.ok(before.ok && before.fixes.length === 1 && before.raw.get('dry') === true && before.raw.get('text') === 'hello');
});

// Fakes for lookups: a guild with channels and roles, some only fetched (not cached).
const user = (id: string) => ({ id, username: `u${id}` });
const guild = {
  members: {
    resolve: async (id: string) => (id === '111111111111111111' ? { id, member: true } : Promise.reject(new Error('Unknown Member'))),
  },
  channels: new Map([
    ['300', { id: '300', name: 'general' }],
    ['301', { id: '301', name: 'dupe' }],
    ['302', { id: '302', name: 'dupe' }],
  ]),
  fetchChannels: async () => [
    { id: '300', name: 'general' },
    { id: '303', name: 'uncached' },
  ],
  roles: new Map([
    ['400', { id: '400', name: 'Mods' }],
    ['401', { id: '401', name: 'Twin' }],
    ['402', { id: '402', name: 'twin' }],
  ]),
  fetchRoles: async () => [{ id: '400', name: 'Mods' }],
};
const where = {
  client: {
    users: { resolve: async (id: string) => (id === '111111111111111111' ? user(id) : Promise.reject(new Error('Unknown User'))) },
  },
  guild: async () => guild,
} as unknown as Parameters<typeof resolveOptions>[2];

const resolve = async (options: CommandOption[], text: string) => {
  const p = parseOptions(options, text);
  if (!p.ok) return p.error;
  const r = await resolveOptions(options, p.raw, where);
  return r.ok ? r.values : r.error;
};

test('scalars: int, number, bool, string; ranges, choices, defaults', async () => {
  const opts: CommandOption[] = [
    { name: 'n', type: 'int', min: 1, max: 10 },
    { name: 'x', type: 'number', required: false },
    { name: 'on', type: 'bool', default: true },
    { name: 'pick', type: 'string', choices: ['Red', 'blue'], default: 'blue' },
  ];
  assert.deepEqual(await resolve(opts, '5'), { n: 5, x: undefined, on: true, pick: 'blue' });
  assert.deepEqual(await resolve(opts, '5 -1.5 off RED'), { n: 5, x: -1.5, on: false, pick: 'Red' });
  assert.match((await resolve(opts, '1.5')) as string, /`n` must be a whole number, not `1.5`/);
  assert.match((await resolve(opts, '99999999999999999999')) as string, /`n` must be a whole number/, 'not exactly representable');
  assert.match((await resolve(opts, '""')) as string, /`n` is empty/);
  assert.deepEqual(await resolve(opts, '5 ""'), { n: 5, x: undefined, on: true, pick: 'blue' }, 'an empty optional is not given');
  assert.match((await resolve(opts, '11')) as string, /`n` must be 1 to 10/);
  assert.match((await resolve(opts, '5 abc')) as string, /`x` must be a number/);
  assert.match((await resolve(opts, '5 1 maybe')) as string, /`on` must be yes or no/);
  assert.match((await resolve(opts, '5 1 yes green')) as string, /`pick` must be one of `Red`, `blue`/);
  assert.match((await resolve(opts, '')) as string, /`n` is missing/);
  const short: CommandOption[] = [{ name: 's', type: 'string', min: 2, max: 3 }];
  assert.match((await resolve(short, 'abcd')) as string, /must be 2 to 3 characters/);
  // Echoed input is in a code span, on one line.
  assert.match((await resolve(opts, '"a`\nb"')) as string, /not `aˋ b`/);
});

test('user and member: mention or ID, looked up; not found is an error', async () => {
  const u: CommandOption[] = [{ name: 'u', type: 'user' }];
  const m: CommandOption[] = [{ name: 'm', type: 'member' }];
  assert.equal(((await resolve(u, '<@111111111111111111>')) as { u: { id: string } }).u.id, '111111111111111111');
  assert.equal(((await resolve(u, '<@!111111111111111111>')) as { u: { id: string } }).u.id, '111111111111111111');
  assert.equal(((await resolve(m, '111111111111111111')) as { m: { id: string } }).m.id, '111111111111111111');
  assert.match((await resolve(u, '222222222222222222')) as string, /couldn't find a user/);
  assert.match((await resolve(m, '<@222222222222222222>')) as string, /couldn't find a member/);
  assert.match((await resolve(m, 'bob')) as string, /couldn't find a member `bob`/);
});

test('user: an incomplete cached user (flags null) is fetched; a failed fetch is not found', async () => {
  const fetched: string[] = [];
  const partial = (id: string) => ({ id, flags: null });
  const at = (fetchOk: boolean) =>
    ({
      client: {
        users: {
          resolve: async (id: string) => partial(id),
          fetch: async (id: string) => {
            fetched.push(id);
            return fetchOk ? { id, flags: 0 } : Promise.reject(new Error('Unknown User'));
          },
        },
      },
      guild: async () => null,
    }) as unknown as Parameters<typeof resolveOptions>[2];
  const u: CommandOption[] = [{ name: 'u', type: 'user' }];
  const ok = await resolveOptions(u, new Map([['u', '111111111111111111']]), at(true));
  assert.ok(ok.ok && (ok.values.u as { flags: number }).flags === 0);
  const gone = await resolveOptions(u, new Map([['u', '111111111111111111']]), at(false));
  assert.ok(!gone.ok && /couldn't find a user/.test(gone.error));
  assert.deepEqual(fetched, ['111111111111111111', '111111111111111111']);
});

test('channel and role: mention, ID or name, in this guild only; ambiguous names are refused', async () => {
  const c: CommandOption[] = [{ name: 'c', type: 'channel' }];
  const r: CommandOption[] = [{ name: 'r', type: 'role' }];
  const id = async (o: CommandOption[], text: string) => {
    const v = await resolve(o, text);
    return typeof v === 'string' ? v : (Object.values(v)[0] as { id: string }).id;
  };
  assert.equal(await id(c, '<#300>'), '300');
  assert.equal(await id(c, '300'), '300');
  assert.equal(await id(c, '#general'), '300');
  assert.equal(await id(c, 'uncached'), '303', 'fetched when the cache misses');
  assert.match(await id(c, 'General'), /couldn't find a channel/, 'channel names are exact');
  assert.match(await id(c, '<#999>'), /couldn't find a channel/, "another guild's channel isn't found");
  assert.match(await id(c, 'dupe'), /matches 2 channels: `#dupe` \(301\), `#dupe` \(302\)\. Use its ID/);
  assert.equal(await id(r, '<@&400>'), '400');
  assert.equal(await id(r, 'mods'), '400', 'role names are any case');
  assert.equal(await id(r, '@Mods'), '400');
  assert.match(await id(r, '999'), /couldn't find a role/, "another guild's role isn't found");
  assert.match(await id(r, 'TWIN'), /matches 2 roles/);
});

test('member, channel and role options make a command guild-only', () => {
  assert.ok(needsGuild([{ name: 'm', type: 'member' }]));
  assert.ok(needsGuild([{ name: 'c', type: 'channel' }]));
  assert.ok(needsGuild([{ name: 'r', type: 'role' }]));
  assert.ok(!needsGuild([{ name: 'u', type: 'user' }]));
  assert.ok(!needsGuild(undefined));
});

test('generated usage and help lines', () => {
  assert.equal(optionsUsage(give), '<user> [amount] [reason...]');
  assert.deepEqual(describeOptions(give), [
    '`user` (user): Who gets them',
    '`amount` (int, 1–1000, default `10`)',
    '`reason` (text, optional)',
  ]);
});

test('load-time checks: every mistake is reported, at any depth', () => {
  const run = async () => {};
  const cmd = (options: unknown, extra: Partial<Command> = {}) => ({ name: 'c', description: '', run, options, ...extra }) as Command;
  const problems = (options: unknown, extra?: Partial<Command>) => badOptions([cmd(options, extra)]).join('\n');
  assert.equal(problems(give), '');
  assert.match(problems({}), /"options" must be a list/);
  assert.match(problems([{ name: 'A', type: 'string' }]), /names are lower case/);
  assert.match(
    problems([
      { name: 'a', type: 'string' },
      { name: 'a', type: 'int' },
    ]),
    /used twice/,
  );
  assert.match(problems([{ name: 'a', type: 'date' }]), /"type" must be one of/);
  assert.match(
    problems([
      { name: 'a', type: 'string', required: false },
      { name: 'b', type: 'string' },
    ]),
    /required option can't follow an optional one/,
  );
  assert.match(
    problems([
      { name: 'a', type: 'string', rest: true },
      { name: 'b', type: 'string', required: false },
    ]),
    /only the last option can be "rest"/,
  );
  assert.match(problems([{ name: 'a', type: 'int', rest: true }]), /"rest" is for string options/);
  assert.match(problems([{ name: 'a', type: 'int', choices: [1, 'two'] }]), /"choices" must be a list of int values/);
  assert.match(problems([{ name: 'a', type: 'int', choices: [1.5] }]), /"choices" must be a list of int values/);
  assert.match(problems([{ name: 'a', type: 'bool', choices: [true] }]), /"choices" are for string, int and number/);
  assert.match(problems([{ name: 'a', type: 'user', default: 'x' }]), /a user option can't have a "default"/);
  assert.match(problems([{ name: 'a', type: 'int', default: 'ten' }]), /"default" must be a int/);
  assert.match(problems([{ name: 'a', type: 'int', min: 1, max: 5, default: 10 }]), /"default" must be 1 to 5/);
  assert.match(problems([{ name: 'a', type: 'int', min: 5, max: 1 }]), /"min" is larger than "max"/);
  assert.match(problems([{ name: 'a', type: 'int', required: true, default: 1 }]), /contradict/);
  assert.match(problems(give, { subcommands: [{ name: 's', description: '', run }] }), /can't have subcommands/);
  assert.match(problems(give, { run: undefined }), /options need a "run"/);
  const nested = badOptions([{ name: 'g', description: '', subcommands: [cmd([{ name: 'X', type: 'string' }])] }]);
  assert.match(nested.join(), /^"g c": option "X"/);
});

test('ctx.options is typed from the declaration (compile-time check)', () => {
  type O = OptionsOf<
    [
      { name: 'amount'; type: 'int'; default: 10 },
      { name: 'reason'; type: 'string'; required: false },
      { name: 'mode'; type: 'string'; choices: readonly ['a', 'b'] },
    ]
  >;
  const o = { amount: 1, reason: undefined, mode: 'a' } satisfies O;
  const amount: number = o.amount;
  const reason: string | undefined = o.reason;
  const mode: 'a' | 'b' = o.mode;
  // @ts-expect-error: amount has a default, so it's never undefined
  const bad: O = { amount: undefined, reason: 'x', mode: 'a' };
  assert.ok(amount && mode && reason === undefined && bad);
});
