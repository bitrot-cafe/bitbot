import { access, chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMap, isScalar, parseDocument } from 'yaml';
import { configDir } from './config.js';
import { coreSettings } from './core-settings.js';
import type { PluginMeta } from './plugin-meta.js';
import { configFileName, fits, parseFor, type SettingDef, type SettingValue, storedValue } from './settings.js';

/*
 * Plugin config files: config/<id>.yaml (BITBOT_CONFIG_DIR). They hold what can't be set from chat (secrets)
 * and pins (a value there wins over chat and can't be changed from it). Generated from the plugin's
 * package.json, so no plugin code runs; the bot creates a file once and never edits it. Once the file differs
 * from the plugin's current template (filled in, or the plugin's settings changed), the bot keeps the current
 * template next to it as <id>.example.yaml, rewritten when the template changes and never removed (an
 * operator may delete it).
 *
 * Every value is read as text (YAML's failsafe schema: an unquoted 19-digit ID stays exact) and parsed like a
 * value typed in chat. Errors never quote a value: the file holds secrets.
 */

const fileOf = (id: string) => join(configDir, `${id}.yaml`);
/** Whether config/<id>.yaml exists. */
export const configExists = (id: string) =>
  access(fileOf(id)).then(
    () => true,
    () => false,
  );
const exampleOf = (id: string) => join(configDir, `${id}.example.yaml`);

const entries = (meta: PluginMeta) => Object.entries(meta.config ?? {});
/** Secret settings a value is needed for: required ones, and members of a group that has a secret. */
function neededSecrets(meta: PluginMeta) {
  const groups = (meta.requireOneOf ?? []).filter((g) => g.some((k) => meta.config?.[k]?.secret));
  const required = entries(meta)
    .filter(([, d]) => d.secret && d.required)
    .map(([k]) => k);
  return { required, groups };
}

/** Whether the plugin can't load without a value in its file (a required secret, or a group with a secret). */
export const needsFile = (meta: PluginMeta) => {
  const { required, groups } = neededSecrets(meta);
  return required.length > 0 || groups.length > 0;
};

/** The file a plugin gets: one comment line per setting, values only for what can't be set anywhere else. */
export function template(meta: PluginMeta, prefix = coreSettings.prefix()): string {
  const { required, groups } = neededSecrets(meta);
  const hasSecrets = entries(meta).some(([, d]) => d.secret);
  const lines = [`# ${meta.title} (${meta.id}) v${meta.version}${hasSecrets ? ": settings that can't be set or seen from chat." : ''}`];
  if (hasSecrets) {
    lines.push(`# Fill these in, then: ${prefix}admin plugins start ${meta.id}   (or restart the bot)`);
    const needs = [required.length ? required.join(', ') : '', ...groups.map((g) => `at least one of ${g.join(' / ')}`)].filter(Boolean);
    if (needs.length) lines.push(`# Required: ${needs.join(', and ')}.`);
  } else {
    lines.push("# A value set here is enforced: it can't be changed from chat.");
    lines.push(`# Leave a line commented out to manage that setting with ${prefix}admin config.`);
  }
  const groupOf = (key: string) => (meta.requireOneOf ?? []).find((g) => g.includes(key));
  const shownGroups = new Set<string[]>();
  for (const [key, def] of entries(meta)) {
    const group = groupOf(key);
    if (group && shownGroups.has(group)) continue; // written with the group's first member
    lines.push('');
    if (group) {
      shownGroups.add(group);
      const live = groups.includes(group);
      lines.push(`# ONE OF ${group.join(' / ')} is required (${group.length > 2 ? 'several' : 'both'} may be set).`);
      for (const k of group) lines.push(...settingLines(prefix, meta.id, k, meta.config![k]!, live && !!meta.config![k]!.secret, false));
    } else lines.push(...settingLines(prefix, meta.id, key, def, required.includes(key), true));
  }
  return `${lines.join('\n')}\n`;
}

function settingLines(prefix: string, id: string, key: string, def: SettingDef, live: boolean, label: boolean) {
  const kind = label ? (def.required ? 'REQUIRED' : 'Optional') : '';
  const how = def.secret ? '' : ` Normally: ${prefix}admin config set ${id} ${key} <value>`;
  const comment = `# ${kind ? `${kind}: ` : ''}${def.description}${how}`;
  return [comment, `${live ? '' : '# '}${key}: ""`];
}

/** Warned about once per run: a config folder others can list (the files themselves are 600). */
let openFolderWarned = false;

/**
 * Create the plugin's file if it has settings and none exists (mode 600, in a folder of mode 700; `wx`, so an
 * existing file or link is never written through). When one exists and differs from the template, keep the
 * template as <id>.example.yaml. `unwritable`: why the folder can't be written; `warning`: it's open to others;
 * `example`: the example file was written or replaced just now.
 */
export async function ensureConfigFile(meta: PluginMeta): Promise<{ unwritable: string | null; warning: string | null; example: boolean }> {
  const done = (warning: string | null = null, example = false) => ({ unwritable: null, warning, example });
  if (!entries(meta).length) return done();
  const text = template(meta);
  try {
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    let warning: string | null = null;
    if (!openFolderWarned && ((await stat(configDir)).mode & 0o077) !== 0) {
      openFolderWarned = true;
      warning = `${configDir} can be read by other users; make it mode 700 (the bot only creates it that way)`;
    }
    try {
      await writeFile(fileOf(meta.id), text, { flag: 'wx', mode: 0o600 });
      return done(warning);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const current = await readFile(fileOf(meta.id), 'utf8').catch(() => null);
    if (current === text) return done(warning);
    const example = await readFile(exampleOf(meta.id), 'utf8').catch(() => null);
    if (example === text) return done(warning);
    // The example is the bot's own file: replaced, never written through (it may be a link).
    await rm(exampleOf(meta.id), { force: true });
    await writeFile(exampleOf(meta.id), text, { flag: 'wx', mode: 0o600 });
    await chmod(exampleOf(meta.id), 0o600);
    return done(warning, true);
  } catch (error) {
    return {
      unwritable: `couldn't write ${configFileName(meta.id)} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}); check that ${configDir} is writable`,
      warning: null,
      example: false,
    };
  }
}

export type FileValues = { values: Map<string, SettingValue>; problems: string[]; warnings: string[] };

/** What a type accepts, for error messages that can't quote the value. */
const expected = (def: SettingDef) =>
  `isn't a valid ${def.type === 'id' ? 'ID' : def.type === 'url' ? 'http(s) URL' : def.type}${def.pattern ? ` matching ${def.pattern}` : ''}`;

/**
 * Read the plugin's file. Missing, empty or all comments: no values. `problems` keep the plugin from loading
 * (malformed YAML, an invalid value); `warnings` don't (unknown keys).
 */
export async function readConfigFile(meta: PluginMeta): Promise<FileValues> {
  const result: FileValues = { values: new Map(), problems: [], warnings: [] };
  const name = configFileName(meta.id);
  let text: string;
  try {
    text = await readFile(fileOf(meta.id), 'utf8');
  } catch (error) {
    // No file (or no folder to hold one): no values.
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      result.problems.push(`${name} can't be read (${(error as NodeJS.ErrnoException).code})`);
    return result;
  }
  const doc = parseDocument(text, { schema: 'failsafe', prettyErrors: false });
  if (doc.errors.length) {
    // The parser's own message quotes the line, which may hold a secret: the line number only.
    const line = text.slice(0, doc.errors[0]!.pos[0]).split('\n').length;
    result.problems.push(`${name} isn't valid YAML (line ${line})`);
    return result;
  }
  if (doc.contents === null) return result; // empty, or only comments
  if (!isMap(doc.contents)) {
    result.problems.push(`${name} must be a list of "key: value" lines`);
    return result;
  }
  const defs = meta.config ?? {};
  const unknown: string[] = [];
  const lineOf = (offset: number | undefined) => text.slice(0, offset ?? 0).split('\n').length;
  for (const pair of doc.contents.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : '';
    const def = Object.hasOwn(defs, key) ? defs[key] : undefined;
    if (!def) {
      // By line, never by name: a reversed line puts the value first, and many keys look like setting names.
      const range = isScalar(pair.key) ? pair.key.range : undefined;
      unknown.push(`line ${lineOf(range?.[0])}`);
      continue;
    }
    // "", an empty value, and a bare null or ~ (nobody means the word): unset. A quoted "null" is text.
    if (pair.value === null) continue;
    if (isScalar(pair.value)) {
      const v = pair.value.value;
      if (v === null || v === '') continue;
      if (pair.value.type === 'PLAIN' && typeof v === 'string' && /^(null|Null|NULL|~)$/.test(v)) continue;
    }
    if (!isScalar(pair.value) || typeof pair.value.value !== 'string') {
      result.problems.push(`${name}: ${key} must be a single value, not a list or a map`);
      continue;
    }
    try {
      result.values.set(key, parseFor(def, pair.value.value));
    } catch {
      result.problems.push(`${name}: ${key} ${expected(def)}`);
    }
  }
  if (unknown.length) result.warnings.push(`${name} has settings ${meta.title} doesn't declare (typos?) on ${unknown.join(', ')}`);
  return result;
}

const list = (ks: string[], sep = ', ') => ks.map((k) => `\`${k}\``).join(sep);

/**
 * What a plugin lacks, in words: each missing setting, where it's set (chat, or the config file for a secret),
 * then how to start it. '' when nothing's missing.
 */
export function missingText(meta: PluginMeta, keys: string[], groups: string[][], prefix = coreSettings.prefix(), thenStart = true) {
  if (!keys.length && !groups.length) return '';
  const defs = meta.config ?? {};
  const parts: string[] = [];
  const chat = keys.filter((k) => !defs[k]?.secret);
  const secret = keys.filter((k) => defs[k]?.secret);
  if (chat.length) {
    const one = chat.length === 1;
    const how = `\`${prefix}admin config set ${meta.id} ${one ? chat[0] : '<key>'} <value>\``;
    parts.push(`${list(chat)} ${one ? "is required and isn't" : "are required and aren't"} set. Set ${one ? 'it' : 'them'} with ${how}`);
  }
  if (secret.length)
    parts.push(
      `${list(secret)} ${secret.length === 1 ? 'is' : 'are'} required. Set ${secret.length === 1 ? 'it' : 'them'} in \`${configFileName(meta.id)}\``,
    );
  for (const g of groups) {
    const where = g.some((k) => defs[k]?.secret)
      ? `in \`${configFileName(meta.id)}\``
      : `with \`${prefix}admin config set ${meta.id} <key> <value>\``;
    parts.push(`one of ${list(g, ' / ')} is required. Set it ${where}`);
  }
  return `${parts.join('; ')}${thenStart ? `, then \`${prefix}admin plugins start ${meta.id}\`` : ''}.`;
}

export type SettingsChange = {
  added: string[];
  removed: string[];
  /** Required now and not before (new ones included). */
  required: string[];
  /** requireOneOf groups that are new. */
  groups: string[][];
  /** What it will lack after the update, in missingText's words ('' if nothing). */
  missing: string;
};

/**
 * How a plugin's declared settings change between two versions (for the update prompt), or null if they
 * don't. `missing` checks the new requirements against the values there are now: the config file, the
 * database (bot-wide), the new default. Setting names only: they're validated when package.json is read.
 */
/** Whether a setting of `meta` would have a value under its id: its config file, the stored bot-wide value, its default. */
async function valueCheck(meta: PluginMeta) {
  const defs = meta.config ?? {};
  const file = (await readConfigFile(meta)).values;
  return (k: string) => {
    const def = defs[k]!;
    return file.has(k) || (!def.secret && fits(def, storedValue(meta.id, k))) || (def.default !== undefined && fits(def, def.default));
  };
}

/** What `meta` (under its id) would lack to load: missingText's wording, '' if nothing. */
export async function missingUnder(meta: PluginMeta, prefix = coreSettings.prefix()) {
  const defs = meta.config ?? {};
  const has = await valueCheck(meta);
  const keys = Object.keys(defs).filter((k) => defs[k]!.required && !has(k));
  const groups = (meta.requireOneOf ?? []).filter((g) => !g.some(has));
  return missingText(meta, keys, groups, prefix, false);
}

export async function settingsChange(
  before: PluginMeta | undefined,
  after: PluginMeta,
  prefix = coreSettings.prefix(),
): Promise<SettingsChange | null> {
  const old = before?.config ?? {};
  const now = after.config ?? {};
  const added = Object.keys(now).filter((k) => !Object.hasOwn(old, k));
  const removed = Object.keys(old).filter((k) => !Object.hasOwn(now, k));
  const required = Object.keys(now).filter((k) => now[k]!.required && !old[k]?.required);
  const groupKey = (g: string[]) => [...g].sort().join('\u0000');
  const known = new Set((before?.requireOneOf ?? []).map(groupKey));
  const groups = (after.requireOneOf ?? []).filter((g) => !known.has(groupKey(g)));
  if (!added.length && !removed.length && !required.length && !groups.length) return null;
  const has = await valueCheck(after);
  return {
    added,
    removed,
    required,
    groups,
    missing: missingText(
      after,
      required.filter((k) => !has(k)),
      groups.filter((g) => !g.some(has)),
      prefix,
      false, // it loads at the restart after the update, once they're set
    ),
  };
}
