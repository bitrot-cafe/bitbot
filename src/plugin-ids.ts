import { recorder, who } from './admin-util.js';
import { isName } from './checks.js';
import { confirm } from './confirm.js';
import { declareSettings, loadLate, unloadPlugin } from './loader.js';
import { createLogger } from './logger.js';
import { stoppedText } from './operate.js';
import type { Command, CommandContext } from './plugin.js';
import { configExists, missingUnder } from './plugin-config.js';
import { RESERVED_IDS } from './plugin-meta.js';
import { plugins } from './registry.js';
import {
  dataUnder,
  enabledPaths,
  findPlugin,
  findPluginFolders,
  idHolder,
  idLabel,
  pluginIds,
  protectedIds,
  setPluginId,
  setProtected,
  type PluginFolder,
} from './repos.js';
import { configFileName, forgetSettings } from './settings.js';
import { code } from './text.js';

/*
 * Custom plugin ids (0.6.7). Every plugin has an id in use: the one root gave it (plugin_ids, applied at the
 * folder scan), else the one it declares. It keys the plugin's settings, store, config file, help, audit
 * source and protection. Changing it moves nothing: what was stored under the old id stays there, and
 * switching back brings it back. Protection follows the plugin (root's rule about it, not data).
 */

const log = createLogger('root');
const record = recorder('root');

/** Why plugin `path` can't take id `id`, or null. `folders`: the scan (ids in use). */
export async function idProblem(path: string, id: string, folders: PluginFolder[]): Promise<string | null> {
  if (!isName(id)) return `${code(id)} isn't a valid id: lower case letters, digits and "-"`;
  if (RESERVED_IDS.has(id)) return `${code(id)} is reserved`;
  const holder = await idHolder(id);
  if (holder && holder !== path) {
    const onDisk = folders.some((f) => f.path === holder);
    return `${code(id)} is ${onDisk ? 'the id' : 'reserved for'} ${code(holder)}${onDisk ? '' : ' (not on disk; `--declared` on that path frees it)'}`;
  }
  const other = folders.find((f) => f.path !== path && f.id === id);
  if (other) return `${code(id)} is the id of ${code(other.path)}`;
  return null;
}

/** Counts of what's stored under an id, as one line ("nothing" if empty). */
function describeData(d: Awaited<ReturnType<typeof dataUnder>>) {
  const parts = [
    d.settings ? `${d.settings} setting(s)${d.settingsGuilds ? ` (in ${d.settingsGuilds} guild(s))` : ''}` : '',
    d.entries
      ? `${d.entries} stored entr${d.entries === 1 ? 'y' : 'ies'}${d.entryGuilds || d.entryUsers ? ` (${d.entryGuilds} guild(s), ${d.entryUsers} user(s))` : ''}`
      : '',
    d.configFile ? 'a config file' : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing';
}

/** What a plugin finds under id `to`, with the warnings when something's there (it reads it as its own). */
function foundLines(found: Awaited<ReturnType<typeof dataUnder>>, to: string) {
  const lines = [`• Under ${code(to)} it finds: ${describeData(found)}.`];
  if (found.configFile) lines.push(`  ⚠️ \`${configFileName(to)}\` exists: **this plugin will read the values in it** (secrets included).`);
  if (found.entries || found.settings) lines.push('  ⚠️ **This plugin will read and change that data.**');
  return lines;
}

/** For `enable --id`: what the plugin finds under the id it's enabled with. */
export async function describeFound(to: string) {
  return foundLines(await dataUnder(to, await configExists(to)), to).join('\n');
}

/**
 * What changing `folder`'s id from `from` to `to` means, for the first prompt: what it leaves behind, what it
 * finds, what it would lack, and protection.
 */
async function describeChange(folder: PluginFolder, from: string, to: string, prefix: string) {
  const left = await dataUnder(from, await configExists(from));
  const found = await dataUnder(to, await configExists(to));
  const lines = [
    `Change the id of ${code(folder.path)} from ${code(from)} to ${code(to)}?`,
    `• Under ${code(from)} it leaves: ${describeData(left)}. Nothing is moved; switching back brings it back.`,
    ...foundLines(found, to),
  ];
  if (!found.configFile && folder.meta?.config && Object.keys(folder.meta.config).length)
    lines.push(`  A new \`${configFileName(to)}\` is generated for it: secrets set in \`${configFileName(from)}\` must be set again.`);
  const missing = folder.meta ? await missingUnder({ ...folder.meta, id: to }, prefix) : '';
  if (missing) lines.push(`⚠️ Under ${code(to)} it lacks settings: it stops now and won't start until they're set. ${missing}`);
  if (left.protected && !found.protected) lines.push(`🛡️ ${code(from)} is protected: ${code(to)} gets protected too.`);
  else if (found.protected && !left.protected) lines.push(`🛡️ ${code(to)} is protected: the plugin becomes protected.`);
  return lines.join('\n');
}

/** The plugin `query` names, or a path with a custom id and no folder (for --declared). */
async function lookup(ctx: CommandContext, query: string): Promise<{ folder?: PluginFolder; path: string } | string> {
  try {
    const folder = await findPlugin(query, undefined, ctx.prefix);
    return { folder, path: folder.path };
  } catch (error) {
    if ((await pluginIds()).has(query)) return { path: query };
    return (error as Error).message;
  }
}

export const idCommand: Command = {
  name: 'id',
  description:
    'Show or change the id a plugin runs under (its settings, data, config file and protection follow the id; nothing is moved). --declared: back to the one it declares.',
  options: [
    { name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' },
    { name: 'id', type: 'string', required: false, description: 'The new id' },
    { name: 'declared', type: 'bool', required: false, description: 'Back to the id it declares' },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const found = await lookup(ctx, ctx.options.plugin as string);
    if (typeof found === 'string') return ctx.reply(`Can't find it: ${found}`);
    const { folder, path } = found;
    const wanted = ctx.options.id as string | undefined;
    const back = ctx.options.declared === true;
    if (wanted && back) return ctx.usage('Give a new id or `--declared`, not both.');
    const ids = await pluginIds();
    // A stale row (its plugin isn't on disk): only clearing it makes sense.
    if (!folder) {
      if (!back)
        return ctx.reply(
          `${code(path)} isn't on disk; \`${ctx.prefix}root plugins id ${path} --declared\` frees its id ${code(ids.get(path)!)}.`,
        );
      await setPluginId(path, null, who(ctx));
      await record(ctx, 'plugin.id', path, { from: ids.get(path), to: null });
      log.notice(`Custom id ${ids.get(path)} of ${path} (not on disk) cleared by ${who(ctx)}`);
      return ctx.reply(`Freed the id ${code(ids.get(path)!)} (it was set for ${code(path)}).`);
    }
    const from = folder.id;
    const declared = folder.meta?.declaredId ?? folder.meta?.id ?? folder.id;
    if (!from || !declared) return ctx.reply(`${code(path)}'s package.json can't be read, so it has no id to change.`);
    if (!wanted && !back) {
      return ctx.reply(
        `${code(path)} runs under ${idLabel(folder)}.${folder.meta?.declaredId ? ` Set by root; \`--declared\` goes back to ${code(declared)}.` : ''}`,
      );
    }
    const to = back ? declared : wanted!;
    if (to === from) return ctx.reply(`${code(path)} already runs under ${code(to)}.`);
    const folders = await findPluginFolders();
    const problem = await idProblem(path, to, folders);
    if (problem) return ctx.reply(`Can't use that id: ${problem}.`);

    const first = await confirm(ctx, await describeChange(folder, from, to, ctx.prefix));
    if (!first.ok) return first.prompt.edit({ content: 'Cancelled.' });
    const second = await confirm(ctx, `Sure? ${code(path)} runs under ${code(to)} from now on. Its data under ${code(from)} stays there.`);
    if (!second.ok) return second.prompt.edit({ content: 'Cancelled.' });
    // Checked again: another root may have taken the id while the prompts waited.
    const late = await idProblem(path, to, await findPluginFolders());
    if (late) return second.prompt.edit({ content: `Not changed: ${late}.` });

    // The database first: if the bot dies now, it starts under the new id.
    await setPluginId(path, to === declared ? null : to, who(ctx));
    // Protection is root's rule about the plugin: it follows. (The old id stays protected too.)
    if ((await protectedIds()).has(from)) await setProtected(to, who(ctx));
    await record(ctx, 'plugin.id', path, { from, to });
    log.notice(`Plugin ${path} now runs under the id ${to} (was ${from}), set by ${who(ctx)}`);

    const moved = await findPlugin(path, undefined, ctx.prefix);
    const loaded = plugins.some((p) => p.path === path);
    let note = '';
    if (loaded) {
      await second.prompt.edit({ content: `Restarting ${code(path)} under ${code(to)}: stopping it first…` });
      const { problem: unclean } = await unloadPlugin(path);
      if (unclean) note = ` ${stoppedText(path, unclean, ctx.prefix)}`;
    }
    // Its settings under the old id are no longer its own (unless another plugin uses that id).
    if (!plugins.some((p) => p.meta.id === from)) forgetSettings(from);
    if (loaded && !note) {
      const failed = await loadLate(moved, ctx.client);
      note = failed ? ` It didn't load under the new id: ${failed.reason}` : ' It was stopped and loaded again under it.';
    } else if (!loaded && (await enabledPaths()).has(path) && moved.meta) {
      // Not running (stopped, or waiting): its settings, under the new id, stay editable.
      await declareSettings(moved.meta, path);
    }
    return second.prompt.edit({ content: `${code(path)} now runs under ${code(to)}.${note}` });
  },
};
