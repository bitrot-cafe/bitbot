import { FIXED_ENV, readEnv } from './config.js';
import { db } from './db/index.js';
import { NONE as GLOBAL } from './db/schema.js';
import { code } from './text.js';
import { isId, isOff, isOn } from './checks.js';

/*
 * Settings: typed values, declared per scope ("core", or a plugin's id: bitbot.id), stored in the database
 * and editable from chat (!admin config).
 *
 * Resolution, highest wins: a pin (core: environment variable or NAME_FILE; a plugin: its config file,
 * config/<id>.yaml) → the guild's value (perGuild settings only) → the bot-wide value → declared default.
 * A pinned value can't be changed from chat; remove the pin to manage it here instead. Secrets come from
 * pins only: never stored, never settable from chat, never shown.
 *
 * Env is read once, when a scope is declared (it's bootstrap configuration), and every stored row is
 * loaded into memory at startup, so reads are synchronous, cheap and can't throw.
 */

export type SettingType = 'string' | 'number' | 'boolean' | 'id' | 'url';
export type SettingValue = string | number | boolean;

export type SettingDef = {
  type: SettingType;
  description: string;
  default?: SettingValue;
  /** The plugin/core can't work without it. A plugin with one missing isn't loaded. */
  required?: boolean;
  /** Tokens, passwords: never stored in the database (core: BITBOT_<KEY>(_FILE); a plugin: config/<id>.yaml). */
  secret?: boolean;
  /** Core settings only: `false` means no environment variable (otherwise BITBOT_<KEY> pins it, over the database). */
  env?: false;
  /** For strings: a regular expression the whole value must match (it's anchored for you), e.g. "\\S{1,8}". */
  pattern?: string;
  /** Changes only apply after a restart (shown as a hint). */
  restart?: boolean;
  /** Each guild can have its own value (falling back to the bot-wide one). Never for secrets. */
  perGuild?: boolean;
  /** Only bot root may change it from chat (it affects the bot's host or turns safety checks off). */
  rootOnly?: boolean;
};

export type Source = 'env' | 'file' | 'guild' | 'db' | 'default' | 'missing';
export type Resolved = { value: SettingValue | undefined; source: Source; envName: string };

type Scope = {
  defs: Record<string, SettingDef>;
  /** Pins: core settings from the environment, a plugin's from its config file. */
  env: Map<string, SettingValue>;
  file: Map<string, SettingValue>;
  /** Groups of which at least one must be set (a plugin's requireOneOf). */
  oneOf: string[][];
};
const scopesById = new Map<string, Scope>();
/** Stored values: guild ('' = bot-wide) → "scope\0key" → value. */
const stored = new Map<string, Map<string, SettingValue>>();
const id = (scope: string, key: string) => `${scope}\u0000${key}`;

/**
 * The env variable that pins a setting: BITBOT_<KEY> for a core setting, '' for none (`env: false`). Plugins
 * never read the environment, so their settings have none.
 */
export const envNameFor = (scope: string, key: string, def: SettingDef) =>
  def.env === false || scope !== 'core' ? '' : `BITBOT_${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

/** Names a derived one can't take: the fixed ones, and each with `_FILE` (readEnv's secret-file form). */
const takenEnv = new Set(FIXED_ENV.flatMap((n) => [n, `${n}_FILE`]));

const patterns = new Map<string, RegExp>();
/** A setting's pattern, matching the whole value (as documented), compiled once. Throws if it's invalid. */
function patternOf(source: string) {
  let re = patterns.get(source);
  if (!re) patterns.set(source, (re = new RegExp(`^(?:${source})$`, 'u')));
  return re;
}

/** parseValue plus the setting's own rules (pattern). */
export function parseFor(def: SettingDef, raw: string): SettingValue {
  const value = parseValue(def.type, raw);
  if (def.pattern && typeof value === 'string' && !patternOf(def.pattern).test(value)) {
    throw new Error(`${code(raw)} isn't allowed here (must match ${def.pattern})`);
  }
  return value;
}

/**
 * Whether a value (a declared default, or one stored earlier) is valid for the setting as declared now.
 * A plugin may change a setting's type or pattern between versions; a stored value that no longer fits
 * is ignored, as if unset.
 */
export function fits(def: SettingDef, value: unknown): value is SettingValue {
  if (def.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (def.type === 'boolean') return typeof value === 'boolean';
  if (typeof value !== 'string') return false;
  try {
    parseFor(def, value);
    return true;
  } catch {
    return false;
  }
}

/** Parse text (from env or chat) into the setting's type. Throws a user-readable message. */
export function parseValue(type: SettingType, raw: string): SettingValue {
  const text = raw.trim();
  switch (type) {
    case 'string':
      return raw;
    case 'number': {
      const n = Number(text);
      if (text === '' || !Number.isFinite(n)) throw new Error(`${code(raw)} isn't a number`);
      return n;
    }
    case 'boolean':
      if (isOn(text)) return true;
      if (isOff(text)) return false;
      throw new Error(`${code(raw)} isn't true/false`);
    case 'id':
      if (!isId(text)) throw new Error(`${code(raw)} isn't an ID (digits only)`);
      return text;
    case 'url': {
      let url: URL | undefined;
      try {
        url = new URL(text);
      } catch {}
      if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new Error(`${code(raw)} isn't an http(s) URL`);
      return url.toString();
    }
  }
}

/**
 * Declare (or re-declare) a scope's settings and read their environment variables. Returns the problems
 * found (an env value of the wrong type, an unreadable NAME_FILE, a perGuild secret); a setting with a
 * bad env value is treated as not set by env. The caller decides what a problem means: the core refuses
 * to start, a plugin isn't loaded.
 */
export function defineSettings(
  scope: string,
  defs: Record<string, SettingDef>,
  { file = new Map(), oneOf = [] }: { file?: Map<string, SettingValue>; oneOf?: string[][] } = {},
): string[] {
  const env = new Map<string, SettingValue>();
  const problems: string[] = [];
  for (const [key, def] of Object.entries(defs)) {
    if (def.secret && def.perGuild) problems.push(`${key}: a secret can't be perGuild`);
    if (def.pattern) {
      try {
        patternOf(def.pattern);
      } catch {
        problems.push(`${key}: pattern ${def.pattern} isn't a valid regular expression`);
        continue; // nothing else about it can be checked
      }
    }
    if (def.default !== undefined && !fits(def, def.default)) {
      problems.push(
        `${key}: the default ${JSON.stringify(def.default)} isn't a valid ${def.type}${def.pattern ? ` matching ${def.pattern}` : ''}`,
      );
    }
    const name = envNameFor(scope, key, def);
    if (!name) continue;
    if (takenEnv.has(name) || takenEnv.has(`${name}_FILE`)) {
      problems.push(`${key}: its environment variable ${name} clashes with the bot's own ${takenEnv.has(name) ? name : `${name}_FILE`}`);
      continue;
    }
    let raw: string | undefined;
    try {
      raw = readEnv(name);
      if (raw !== undefined) env.set(key, parseFor(def, raw));
    } catch (error) {
      // Parse errors quote the value: never a secret's, since this goes to the console and the log channel.
      const hide = def.secret && raw !== undefined;
      problems.push(
        `${name}: ${hide ? `the value isn't a valid ${def.type}${def.pattern ? ` matching ${def.pattern}` : ''}` : (error as Error).message}`,
      );
    }
  }
  scopesById.set(scope, { defs, env, file, oneOf });
  return problems;
}

/** Forget a scope's declaration (a plugin that didn't load after all). Its stored values are kept. */
export const forgetSettings = (scope: string) => void scopesById.delete(scope);

export const scopes = () => [...scopesById.keys()];
export const definitionsOf = (scope: string) => scopesById.get(scope)?.defs ?? {};

function defOf(scope: string, key: string): SettingDef {
  const def = scopesById.get(scope)?.defs[key];
  if (!def) throw new Error(`No setting ${code(key)} in ${code(scope)}`);
  return def;
}

const storedIn = (guildId: string) => {
  let map = stored.get(guildId);
  if (!map) stored.set(guildId, (map = new Map()));
  return map;
};

/** Load every stored setting into memory. Call once after the database is open. */
export async function loadSettings() {
  stored.clear();
  for (const row of await db().selectFrom('settings').selectAll().execute()) {
    try {
      storedIn(row.guild_id).set(id(row.scope, row.key), JSON.parse(row.value));
    } catch {} // unreadable: treated as unset (resolve ignores what doesn't fit, too)
  }
}

/** Where a setting's value comes from, and what it is. Pass a guild for perGuild settings. */
export function resolve(scope: string, key: string, guildId = GLOBAL): Resolved {
  const def = defOf(scope, key);
  const envName = envNameFor(scope, key, def);
  const fromEnv = scopesById.get(scope)!.env.get(key);
  if (fromEnv !== undefined) return { value: fromEnv, source: 'env', envName };
  const fromFile = scopesById.get(scope)!.file.get(key);
  if (fromFile !== undefined) return { value: fromFile, source: 'file', envName };
  if (!def.secret) {
    const k = id(scope, key);
    const guild = guildId && def.perGuild ? stored.get(guildId)?.get(k) : undefined;
    if (fits(def, guild)) return { value: guild, source: 'guild', envName };
    const global = stored.get(GLOBAL)?.get(k);
    if (fits(def, global)) return { value: global, source: 'db', envName };
  }
  if (def.default !== undefined) return { value: def.default, source: 'default', envName };
  return { value: undefined, source: 'missing', envName };
}

/** The value stored in the database (bot-wide by default), whatever its type: for previews, before a declaration. */
export const storedValue = (scope: string, key: string, guildId = GLOBAL) => stored.get(guildId)?.get(id(scope, key));

/** A setting's current value (undefined if unset and no default). */
export function getSetting<T extends SettingValue = SettingValue>(scope: string, key: string, guildId = GLOBAL): T | undefined {
  return resolve(scope, key, guildId).value as T | undefined;
}

/** Store a setting from chat input (bot-wide, or for one guild). Throws a user-readable reason if that's not allowed. */
export async function setSetting(scope: string, key: string, raw: string, by: string, guildId = GLOBAL) {
  const def = defOf(scope, key);
  if (def.secret)
    throw new Error(
      scope === 'core'
        ? `${key} is a secret: set it with ${envNameFor(scope, key, def) || 'an environment variable'} (or _FILE)`
        : `${key} is a secret: set it in ${configFileName(scope)}`,
    );
  if (guildId && !def.perGuild) throw new Error(`${key} is a bot-wide setting; it can't be set per guild`);
  const r = resolve(scope, key, guildId);
  if (r.source === 'env') throw new Error(`${key} is set by ${r.envName} in the environment; change or remove it there`);
  if (r.source === 'file') throw new Error(`${key} is set in ${configFileName(scope)}; change it there`);
  const value = parseFor(def, raw);
  const row = { guild_id: guildId, scope, key, value: JSON.stringify(value), updated_at: new Date().toISOString(), updated_by: by };
  await db()
    .insertInto('settings')
    .values(row)
    .onConflict((oc) =>
      oc.columns(['guild_id', 'scope', 'key']).doUpdateSet({ value: row.value, updated_at: row.updated_at, updated_by: by }),
    )
    .execute();
  storedIn(guildId).set(id(scope, key), value);
  return value;
}

/** Remove a stored value (back to the bot-wide value, env or default). */
export async function unsetSetting(scope: string, key: string, guildId = GLOBAL) {
  defOf(scope, key);
  if (resolve(scope, key, guildId).source === 'file') throw new Error(`${key} is set in ${configFileName(scope)}; change it there`);
  await db().deleteFrom('settings').where('guild_id', '=', guildId).where('scope', '=', scope).where('key', '=', key).execute();
  stored.get(guildId)?.delete(id(scope, key));
}

/** A plugin's config file, as named in messages (the documented name; BITBOT_CONFIG_DIR may move the folder). */
export const configFileName = (scope: string) => `config/${scope}.yaml`;

/** What a scope lacks: required settings without a value, and requireOneOf groups with none set. */
export function missingSettings(scope: string): { keys: string[]; groups: string[][] } {
  const s = scopesById.get(scope);
  if (!s) return { keys: [], groups: [] };
  const unset = (key: string) => s.defs[key] === undefined || resolve(scope, key).value === undefined;
  return {
    keys: Object.entries(s.defs)
      .filter(([key, def]) => def.required && unset(key))
      .map(([key]) => key),
    groups: s.oneOf.filter((group) => group.every(unset)),
  };
}

/** Every setting in a scope, for display. Secret values are never included, only whether they're set. */
export function describeScope(scope: string, guildId = GLOBAL) {
  const { keys, groups } = missingSettings(scope);
  const lacking = new Set([...keys, ...groups.flat()]);
  return Object.entries(definitionsOf(scope)).map(([key, def]) => {
    const r = resolve(scope, key, guildId);
    return {
      key,
      def,
      source: r.source,
      envName: r.envName,
      display: r.value === undefined ? undefined : def.secret ? '(set)' : String(r.value),
      missing: lacking.has(key),
    };
  });
}

/** What a scope lacks, one entry each: "key", or "a / b" for a group of which one is needed. */
export function missingRequired(scope: string) {
  const { keys, groups } = missingSettings(scope);
  return [...keys, ...groups.map((g) => g.join(' / '))];
}

/** A scope's settings as a plugin sees them (ctx.config / bot.config). Unknown keys read as undefined. */
export function configFor(scope: string) {
  return {
    get: <T extends SettingValue = SettingValue>(key: string, guildId?: string) =>
      (definitionsOf(scope)[key] ? getSetting<T>(scope, key, guildId) : undefined) as T | undefined,
    missing: () => missingRequired(scope),
  };
}
