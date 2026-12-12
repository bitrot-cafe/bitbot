import { EmbedBuilder } from '@fluxerjs/core';
import { recorder, sourceLabel, who } from './admin-util.js';
import { clip, code, fitMessage, oneLine, PROMPT_MAX } from './text.js';
import { approveAndLoad, refusedNote } from './approvals.js';
import { forgetPlugin, loadLate, STOPPED, timeouts, unloadPlugin } from './loader.js';
import { confirm } from './confirm.js';
import { chunk, paginate } from './paginate.js';
import { approve, depsState, describeDeps, isApproved } from './deps.js';
import { stateOf, stoppedText } from './operate.js';
import { settingsChange } from './plugin-config.js';
import { describeFound, idCommand, idProblem } from './plugin-ids.js';
import { safeMode, safeModeReason } from './config.js';
import { coreSettings } from './core-settings.js';
import { usageLine, writeHelpPage } from './help.js';
import { restart } from './lifecycle.js';
import { createLogger, isDebug, setDebug } from './logger.js';
import { permissionLabel } from './permissions.js';
import type { Command } from './plugin.js';
import { disabledPlugins, leaves, plugins, type Module } from './registry.js';
import {
  abortAdd,
  applyUpdates,
  disablePlugin,
  enablePlugin,
  enabledPaths,
  findPlugin,
  findPluginFolders,
  finishAdd,
  idLabel,
  pluginIds,
  setPluginId,
  listRepos,
  previewUpdates,
  protectedIds,
  removeRepo,
  repoRows,
  setProtected,
  stoppedPlugins,
  startAdd,
  type PendingUpdate,
  type PluginFolder,
} from './repos.js';
import { describeScope, resolve, scopes, setSetting } from './settings.js';
import { refreshStatus } from './status.js';
import { build } from './build.js';
import { API_VERSION, checkApiVersion, checkFluxerRange } from './version.js';

/*
 * !root: things that change the bot itself (its code, its process, its debug mode). Root only, inherited
 * from the group. Plugin commands that require the root role are mounted here too.
 */

const log = createLogger('root');
const record = recorder('root');

/** One line per plugin with its API and fluxer.js compatibility, for the add/update prompts. */
function compatList(found: { path: string; api?: string; fluxer?: string; problem?: string }[]) {
  if (!found.length) return '  **no plugins**';
  return found
    .map(({ path, api, fluxer, problem }) => {
      if (problem) return `  • \`${path}\`: ⛔ ${clip(oneLine(problem), 200)}: **can't be enabled**`;
      const c = checkApiVersion(api);
      const f = checkFluxerRange(fluxer);
      const note =
        c.status === 'incompatible'
          ? `⛔ ${c.reason}: **won't load**`
          : f.status === 'incompatible'
            ? `⛔ ${f.reason}: **won't load**`
            : `✅ API ${api} · fluxer.js ${code(fluxer ?? '')}`;
      return `  • \`${path}\`: ${note}`;
    })
    .join('\n');
}

/** "✅ Plugin: 0.4 | Bot: 0.4"; a version that doesn't match the bot's is bold (⚠️ an older minor, loads; ❌ won't). */
function apiLine(api?: string) {
  const status = checkApiVersion(api).status;
  const icon = status === 'incompatible' ? '❌' : api === API_VERSION ? '✅' : '⚠️';
  return `${icon} Plugin: ${api === API_VERSION ? api : `**${api ?? 'not declared'}**`} | Bot: ${API_VERSION}`;
}

/** "✅ Plugin: `3` | Bot: 3.5.0"; ❌ when the bot's fluxer.js is outside the plugin's range. */
function fluxerLine(range?: string) {
  const ok = checkFluxerRange(range).status === 'ok';
  return `${ok ? '✅' : '❌'} Plugin: ${range ? `\`${range}\`` : '**not declared**'} | Bot: ${build.fluxer}`;
}

const compatOf = (f: PluginFolder) => ({ path: f.path, api: f.meta?.api, fluxer: f.meta?.fluxer, problem: f.problem });

/** `list` sections, in display order, with the words that pick one. */
const SECTIONS = [
  { key: 'loaded', title: 'Loaded', words: ['loaded'] },
  // Enabled, and stopped by an admin (!admin plugins stop).
  { key: 'stopped', title: 'Stopped', words: ['stopped'] },
  // Enabled, but not loaded: refused (clash, incompatible, broken), waiting for approval, or missing.
  { key: 'failed', title: 'Failed', words: ['failed'] },
  { key: 'available', title: 'Available', words: ['available'] },
] as const;
type SectionKey = (typeof SECTIONS)[number]['key'];
const LIST_PAGE_SIZE = 10;

const pluginsList: Command = {
  name: 'list',
  description: 'Every plugin the bot can see, by state: loaded, stopped, failed (enabled but not loaded, and why), available.',
  usage: '[loaded | stopped | failed | available] [page]',
  botPermissions: ['EmbedLinks'],
  run: async (ctx) => {
    const args = ctx.args;
    let only: SectionKey | undefined;
    let start = 0;
    for (const arg of args.map((a) => a.toLowerCase())) {
      const section = SECTIONS.find((s) => (s.words as readonly string[]).includes(arg));
      if (section) only = section.key;
      else if (/^\d+$/.test(arg) && Number(arg) > 0) start = Number(arg) - 1;
      else return ctx.usage();
    }
    const [folders, enabled, stopped, prot] = await Promise.all([findPluginFolders(), enabledPaths(), stoppedPlugins(), protectedIds()]);
    const loaded = new Map(plugins.map((p) => [p.path, p]));
    const reasons = new Map(disabledPlugins.filter((d) => d.reason !== STOPPED).map((d) => [d.path, d.reason]));
    // Reasons can be long (a missing-setting one runs ~150 characters); `info` has the full text.
    const short = (text: string) => clip(text, 200);
    const entries: { section: SectionKey; text: string }[] = [];
    for (const f of [...folders].sort((x, y) => x.path.localeCompare(y.path))) {
      const shield = f.id && prot.has(f.id) ? '🛡️ ' : '';
      const name = `${shield}\`${f.path}\`${f.title && f.title !== f.path.split('/').pop() ? ` (${f.title})` : ''}${f.meta?.declaredId ? ` · id ${idLabel(f)}` : ''}`;
      const running = loaded.get(f.path);
      // The version that's running; the folder may have changed (or broken) since.
      if (running)
        entries.push({
          section: 'loaded',
          text: `🟢 ${name} v${running.meta.version}${f.problem ? ` · ⚠️ on disk now: ${short(f.problem)}` : ''}`,
        });
      else if (stopped.has(f.path)) entries.push({ section: 'stopped', text: `⚫ ${name}` });
      else if (enabled.has(f.path))
        entries.push({
          section: 'failed',
          text: `🔴 ${name}: ${short(reasons.get(f.path) ?? (safeMode ? 'not loaded: safe mode' : 'enabled; restart to load it'))}`,
        });
      else entries.push({ section: 'available', text: `⚪ ${name}${f.problem ? `: ${short(f.problem)}` : ''}` });
    }
    for (const path of [...enabled].filter((path) => !folders.some((f) => f.path === path)).sort()) {
      entries.push({ section: 'failed', text: `🔴 \`${path}\`: enabled, but not found` });
    }
    const order = (e: { section: SectionKey }) => SECTIONS.findIndex((s) => s.key === e.section);
    const shown = entries.filter((e) => !only || e.section === only).sort((x, y) => order(x) - order(y));
    const counts = Object.fromEntries(SECTIONS.map((s) => [s.key, entries.filter((e) => e.section === s.key).length])) as Record<
      SectionKey,
      number
    >;
    const pages = chunk(shown, LIST_PAGE_SIZE);
    const legend = '🟢 loaded · ⚫ stopped · 🔴 failed · ⚪ available · 🛡️ protected';

    const render = (page: number, reactions: boolean) => {
      let text = safeMode
        ? `**Safe mode** (${safeModeReason}): nothing loads until ${safeModeReason === 'BITBOT_SAFE_MODE=true' ? 'the bot restarts without it' : 'the next restart'}.\n\n`
        : '';
      // A section's heading on every page it appears on.
      for (const s of SECTIONS) {
        const lines = (pages[page] ?? []).filter((e) => e.section === s.key).map((e) => e.text);
        if (lines.length) text += `**${s.title}** (${counts[s.key]})\n${lines.join('\n')}\n\n`;
      }
      if (!shown.length) text += only ? `Nothing ${SECTIONS.find((s) => s.key === only)!.title.toLowerCase()}.` : 'No plugins found.';
      const paging =
        pages.length < 2
          ? ''
          : reactions
            ? `\n⬅️ previous · ➡️ next (page ${page + 1}/${pages.length})`
            : `\npage ${page + 1}/${pages.length} · ${ctx.prefix}root plugins list ${only ? `${only} ` : ''}<page>`;
      return new EmbedBuilder()
        .setTitle(
          `Plugins: ${counts.loaded} loaded${counts.failed ? `, ${counts.failed} failed` : ''}${counts.stopped ? `, ${counts.stopped} stopped` : ''}`,
        )
        .setDescription(text.trim())
        .setFooter({ text: `${legend} · ${ctx.prefix}root plugins info <plugin>${paging}` });
    };
    return paginate(ctx, pages.length, render, { start });
  },
};

const pluginsInfo: Command = {
  name: 'info',
  description: 'Details for one plugin (by path, id or folder name).',
  usage: '<plugin>',
  botPermissions: ['EmbedLinks'],
  run: async (ctx) => {
    const [query] = ctx.args;
    if (!query) return ctx.usage();
    let folder: PluginFolder;
    try {
      folder = await findPlugin(query, undefined, ctx.prefix);
    } catch (error) {
      return ctx.reply((error as Error).message);
    }
    const loaded = plugins.find((p) => p.path === folder.path);
    const meta = folder.meta;
    const repo = folder.repo ? (await repoRows()).find((r) => r.name === folder.repo) : undefined;
    const from = repo
      ? `[${repo.name}](${repo.url})${repo.ref ? ` (${repo.ref})` : ''} at \`${repo.commit.slice(0, 7)}\``
      : folder.source === 'builtin'
        ? 'built in'
        : 'local folder';
    const isProtected = !!folder.id && (await protectedIds()).has(folder.id);
    const state = (await enabledPaths()).has(folder.path)
      ? stateOf(folder.path, { stopped: (await stoppedPlugins()).get(folder.path), isProtected, full: true })
      : `not enabled${isProtected ? ' · 🛡️ protected' : ''}`;
    const embed = new EmbedBuilder()
      .setTitle(folder.title ?? folder.path)
      .setDescription(clip(meta?.description ?? folder.problem ?? '', 1000) || null)
      .addFields(
        { name: 'Path', value: `\`${folder.path}\``, inline: true },
        { name: 'Id', value: idLabel(folder), inline: true },
        { name: 'State', value: state, inline: true },
        ...(meta
          ? [
              { name: 'Version', value: `v${meta.version}`, inline: true },
              { name: 'Author', value: meta.author ?? '—', inline: true },
              { name: 'API', value: apiLine(meta.api), inline: true },
              { name: 'fluxer.js', value: fluxerLine(meta.fluxer), inline: true },
            ]
          : []),
        { name: 'From', value: meta?.repository && !repo ? `${from} · ${meta.repository}` : from },
      );
    if (meta?.config && Object.keys(meta.config).length) {
      // Settings are declared when a plugin loads, so only a loaded one has values (and an `admin config`
      // scope). For any other, list what it declares: another plugin may hold the same id.
      // Declared also for a plugin blocked by a missing setting (so it can be set).
      const value =
        loaded || scopes().includes(meta.id)
          ? `${describeScope(meta.id)
              .map((s) => `${s.missing ? '⚠️ ' : ''}\`${s.key}\` ${s.display === undefined ? '— ' : ''}(${sourceLabel(s)})`)
              .join('\n')}\n\`${ctx.prefix}admin config ${meta.id}\` for details`
          : `${Object.keys(meta.config)
              .map((k) => `\`${k}\``)
              .join(', ')}\n(set once it's loaded)`;
      embed.addFields({ name: 'Settings', value });
    }
    if (meta?.hasDependencies) {
      const deps = await depsState(folder);
      const value =
        deps.state === 'problem'
          ? `⛔ ${deps.problem}`
          : deps.state === 'none'
            ? '—'
            : `${deps.info.direct.map((d) => `\`${d.name}@${d.version}\``).join(', ')} (${deps.info.total} packages) · ` +
              { ready: '✅ approved, installed', install: '✅ approved, installed at the next load', approve: '⏳ not approved' }[
                deps.state
              ] +
              (deps.info.allowed.length ? ` · install scripts run for ${deps.info.allowed.join(', ')}` : '');
      embed.addFields({ name: 'Dependencies', value });
    }
    if (loaded) {
      const all = loaded.commands.flatMap(leaves);
      const perms = [...new Set(all.flatMap((c) => c.botPermissions ?? []))];
      embed.addFields(
        { name: 'Commands', value: all.map((c) => `\`${usageLine(c, ctx.prefix)}\` — ${c.description}`).join('\n') || '—' },
        { name: 'Bot permissions', value: perms.length ? perms.map(permissionLabel).join(', ') : '—' },
      );
    }
    return ctx.reply({ embeds: [embed] });
  },
};

// ---- Plugin repos ---------------------------------------------------------------------------------

const repos: Command = {
  name: 'repos',
  description: 'Plugin repos the bot manages.',
  botPermissions: ['EmbedLinks'],
  run: async (ctx) => {
    const [list, enabled] = await Promise.all([listRepos(), enabledPaths()]);
    if (!list.length) return ctx.reply(`No plugin repos. Add one with \`${ctx.prefix}root plugins add <https-url> [ref]\`.`);
    const embed = new EmbedBuilder()
      .setTitle(`Plugin repos: ${list.length}`)
      .setFooter({ text: `🟢 enabled · ⚪ available · ${ctx.prefix}root plugins enable <plugin>` });
    // One field per repo (an embed has at most 25; a field value holds 1024 characters).
    for (const r of list.slice(0, 25)) {
      const plugins = r.plugins.length
        ? r.plugins.map((p) => `${enabled.has(p.path) ? '🟢' : '⚪'} \`${p.path}\``).join('\n')
        : 'no plugins';
      const value = `${r.url}\n${plugins}`;
      embed.addFields({
        name: `${r.name} · ${r.head ?? 'missing'}${r.ref ? ` (${r.ref})` : ''}`,
        value: clip(value, 1024),
      });
    }
    return ctx.reply({ embeds: [embed] });
  },
};

const add: Command = {
  name: 'add',
  description: 'Clone a plugin repo (any HTTPS git URL) and list its plugins. Enables nothing: plugins are opt-in.',
  usage: '<https-url> [branch|tag] [--name folder]',
  options: [
    { name: 'url', type: 'string', description: 'The HTTPS git URL' },
    { name: 'ref', type: 'string', required: false, description: 'A branch or tag (default: the default branch)' },
    {
      name: 'name',
      type: 'string',
      required: false,
      description: 'The folder name, instead of the one made from the URL (host-owner-repo)',
    },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const { url, ref, name } = ctx.options as { url: string; ref?: string; name?: string };
    let added: Awaited<ReturnType<typeof startAdd>>;
    try {
      added = await startAdd(url, ref, name);
    } catch (error) {
      return ctx.reply(`Couldn't add it: ${(error as Error).message}`);
    }
    const { row, plugins: found, summary } = added;
    const { ok, prompt } = await confirm(
      ctx,
      fitMessage(
        `**${row.name}** at ${code(summary, 100)} contains:\n${compatList(found.map(compatOf))}`,
        `\nAdding it **enables nothing**: you then enable plugins one by one.\nAdd this repo?`,
        PROMPT_MAX,
      ),
    );
    if (!ok) {
      await abortAdd(row.name);
      return prompt.edit({ content: `Cancelled; removed the clone of **${row.name}**.` });
    }
    await finishAdd(row, who(ctx));
    log.notice(`Plugin repo ${row.name} added by ${who(ctx)}`, { url: row.url, ref: row.ref, commit: row.commit });
    await record(ctx, 'repo.add', row.name, { url: row.url, ref: row.ref, commit: row.commit });
    await prompt.edit({
      content: `Added **${row.name}**. Enable plugins with \`${ctx.prefix}root plugins enable <plugin>\`:\n${compatList(found.map(compatOf))}`,
    });
  },
};

const enable: Command = {
  name: 'enable',
  description:
    'Opt a plugin in (builtin, local or from a repo), approving its dependencies, and load it now. --id: run it under another id than it declares.',
  options: [
    { name: 'plugin', type: 'string', description: `The plugin (id, folder name or path; see root plugins list)` },
    { name: 'id', type: 'string', required: false, description: 'Run it under this id instead of the one it declares' },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const query = ctx.options.plugin as string;
    let folder: PluginFolder;
    try {
      folder = await findPlugin(query, undefined, ctx.prefix);
    } catch (error) {
      return ctx.reply(`Can't enable it: ${(error as Error).message}`);
    }
    if ((await enabledPaths()).has(folder.path)) return ctx.reply(`\`${folder.path}\` is already enabled.`);
    // The id it runs under: --id, else one root set earlier (kept across disable), else the declared one.
    const declared = folder.meta?.declaredId ?? folder.id;
    const wanted = ctx.options.id as string | undefined;
    const folders = await findPluginFolders();
    if (wanted && wanted !== folder.id) {
      const problem = await idProblem(folder.path, wanted, folders);
      if (problem) return ctx.reply(`Can't enable it under that id: ${problem}.`);
    } else if (folder.id) {
      // Its id is another enabled plugin's: say how to enable it anyway.
      const enabledNow = await enabledPaths();
      const twin = folders.find((f) => f.path !== folder.path && f.id === folder.id && enabledNow.has(f.path));
      if (twin)
        return ctx.reply(
          `Can't enable it: its id ${code(folder.id)} is already used by ${code(twin.path)}. Enable it under another id: \`${ctx.prefix}root plugins enable ${folder.path} --id <new-id>\`.`,
        );
    }
    const idNote =
      wanted && wanted !== folder.id
        ? `\nId: ${code(wanted)} (it declares ${code(declared ?? '?')}).\n${await describeFound(wanted)}`
        : folder.meta?.declaredId
          ? `\nId in use: ${idLabel(folder)}, set earlier (\`${ctx.prefix}root plugins id ${folder.path} --declared\` goes back).`
          : '';
    const deps = await depsState(folder);
    if (deps.state === 'problem') return ctx.reply(`Can't enable \`${folder.path}\`: ${deps.problem}.`);
    const toApprove = deps.state === 'approve' ? deps.info : null;
    const { ok, prompt } = await confirm(
      ctx,
      `Enable \`${folder.path}\`?${idNote}\n${compatList([compatOf(folder)])}\n` +
        (toApprove
          ? `${describeDeps(folder.path, toApprove)}\n✅ also approves these dependencies.`
          : `⚠️ Plugins run with the bot's token and data. Only enable code you trust.`),
    );
    if (!ok) return prompt.edit({ content: 'Cancelled.' });
    // The id first, so it loads under it. Undone below if the enable doesn't stick.
    const before = (await pluginIds()).get(folder.path);
    if (wanted && wanted !== folder.id) {
      const late = await idProblem(folder.path, wanted, await findPluginFolders());
      if (late) return prompt.edit({ content: `Not enabled: ${late}.` });
      await setPluginId(folder.path, wanted === declared ? null : wanted, who(ctx));
      await record(ctx, 'plugin.id', folder.path, { from: folder.id, to: wanted });
      folder = await findPlugin(folder.path, undefined, ctx.prefix);
    }
    const undoId = async () => {
      if (wanted && wanted !== before) await setPluginId(folder.path, before ?? null, who(ctx)).catch(() => {});
    };
    try {
      await enablePlugin(folder, who(ctx));
    } catch (error) {
      await undoId();
      return prompt.edit({ content: `Couldn't enable it: ${(error as Error).message}` });
    }
    log.notice(`Plugin ${folder.path} enabled by ${who(ctx)}${folder.meta?.declaredId ? ` (id ${folder.id})` : ''}`);
    await record(ctx, 'plugin.enable', folder.path);
    await prompt.edit({
      content: `Enabled \`${folder.path}\`. ${deps.state === 'none' ? 'Loading' : 'Installing its dependencies and loading'} it…`,
    });
    // Loaded now: loading late is safe (only unloading needs a restart).
    const failed = toApprove ? await approveAndLoad(folder, toApprove, ctx.user, ctx.client) : await loadLate(folder, ctx.client);
    if (failed?.refused) {
      // It can't coexist with what's loaded. Left enabled, the next restart would disable both sides of
      // the clash; undo the enable instead.
      await disablePlugin(folder.path).catch(() => {});
      await undoId();
      log.notice(`Plugin ${folder.path} not enabled after all: ${failed.reason}`);
      await record(ctx, 'plugin.disable', folder.path, { reason: failed.reason });
      return prompt.edit({
        content: `Not enabled: \`${folder.path}\` ${failed.reason.startsWith('the id') ? 'conflicts: ' : 'clashes: '}${failed.reason}.`,
      });
    }
    await prompt.edit({
      content: failed
        ? `Enabled \`${folder.path}\`, but it didn't load: ${failed.reason}`
        : `Enabled and loaded \`${folder.path}\`. \`${ctx.prefix}help ${folder.id}\` shows its commands.`,
    });
  },
};

const approveCmd: Command = {
  name: 'approve',
  description: "Approve an enabled plugin's dependencies (when it's waiting for that), install them, and load it.",
  usage: '<plugin>',
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const [query] = ctx.args;
    if (!query) return ctx.usage();
    let folder: PluginFolder;
    try {
      folder = await findPlugin(query, undefined, ctx.prefix);
    } catch (error) {
      return ctx.reply((error as Error).message);
    }
    if (!(await enabledPaths()).has(folder.path))
      return ctx.reply(`\`${folder.path}\` isn't enabled; use \`${ctx.prefix}root plugins enable\`.`);
    const deps = await depsState(folder);
    if (deps.state === 'problem') return ctx.reply(`\`${folder.path}\` can't be installed: ${deps.problem}.`);
    if (deps.state !== 'approve') return ctx.reply(`\`${folder.path}\` has nothing waiting for approval.`);
    // Stopped by an admin: approve only; it installs and loads when it's started.
    const stopped = (await stoppedPlugins()).has(folder.path);
    const { ok, prompt } = await confirm(
      ctx,
      `${describeDeps(folder.path, deps.info)}\n${stopped ? `Approve them? \`${folder.path}\` is stopped, so it loads when it's started.` : `Approve, install, and load \`${folder.path}\`?`}`,
    );
    if (!ok) return prompt.edit({ content: 'Cancelled; nothing changed.' });
    if (stopped) {
      await approve(folder.path, deps.info.lockHash, who(ctx));
      await record(ctx, 'plugin.approve', folder.path, {
        lockHash: deps.info.lockHash,
        packages: deps.info.total,
        scripts: deps.info.allowed,
      });
      log.notice(`Dependencies of ${folder.path} approved by ${who(ctx)} (stopped, not loaded)`);
      return prompt.edit({
        content: `Approved. \`${folder.path}\` is stopped: \`${ctx.prefix}admin plugins start ${folder.path}\` loads it.`,
      });
    }
    await prompt.edit({ content: `Installing \`${folder.path}\`…` });
    const failed = await approveAndLoad(folder, deps.info, ctx.user, ctx.client);
    await prompt.edit({
      content: failed
        ? `Approved, but \`${folder.path}\` didn't load: ${failed.reason}${refusedNote(failed)}`
        : `Approved and loaded \`${folder.path}\`.`,
    });
  },
};

const disable: Command = {
  name: 'disable',
  description:
    'Opt a plugin out (it stays available, its data is kept). A running one gets 30s to finish what it is doing; --force cuts it off at once.',
  options: [
    { name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' },
    { name: 'force', type: 'bool', required: false, description: "Don't wait for it to finish (for a misbehaving plugin)" },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const query = ctx.options.plugin as string;
    const force = ctx.options.force === true;
    // By path even when it's gone from disk (an enabled plugin whose folder was deleted).
    const enabled = await enabledPaths();
    let path = enabled.has(query) ? query : undefined;
    let id: string | undefined;
    if (!path) {
      try {
        ({ path, id } = await findPlugin(query, undefined, ctx.prefix));
      } catch (error) {
        return ctx.reply(`Can't disable it: ${(error as Error).message}`);
      }
    }
    if (!enabled.has(path)) return ctx.reply(`${code(path)} isn't enabled.`);
    const loaded = plugins.find((p) => p.path === path);
    id ??= loaded?.meta.id;
    const { ok, prompt } = await confirm(
      ctx,
      `Disable \`${path}\`?${loaded ? ` It stops in every guild${force ? ' at once (**--force**)' : `, with up to ${timeouts.grace / 1000}s to finish what it's doing`}.` : ''}`,
    );
    if (!ok) return prompt.edit({ content: 'Cancelled.' });
    // The database first: if the bot dies while it winds down, it comes back without it.
    try {
      if (!(await disablePlugin(path))) return prompt.edit({ content: `${code(path)} isn't enabled anymore.` });
    } catch (error) {
      return prompt.edit({ content: `Couldn't disable it: ${(error as Error).message}` });
    }
    log.notice(`Plugin ${path} disabled by ${who(ctx)}${force ? ' (--force)' : ''}`);
    await record(ctx, 'plugin.disable', path, force ? { force } : undefined);
    if (loaded && !force)
      await prompt.edit({ content: `Disabling \`${path}\`: waiting up to ${timeouts.grace / 1000}s for it to finish…` });
    const { problem } = await unloadPlugin(path, { force });
    forgetPlugin(path, id);
    await prompt.edit({ content: stoppedText(path, problem, ctx.prefix, 'Disabled') });
  },
};

/** protect / unprotect: one command each, the same lookup. */
function protection(on: boolean): Command {
  return {
    name: on ? 'protect' : 'unprotect',
    description: on
      ? 'Make a plugin root-only to start, stop and configure (by its id: it stays protected across disable, enable and re-adds).'
      : 'Let admins start, stop and configure a protected plugin again.',
    options: [{ name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' }],
    run: async (ctx) => {
      const query = ctx.options.plugin as string;
      const ids = await protectedIds();
      let id: string | undefined;
      // Unprotect also takes a protected id with no plugin folder (removed from disk, repo gone).
      if (!on && ids.has(query)) id = query;
      else {
        try {
          id = (await findPlugin(query, undefined, ctx.prefix)).id;
        } catch (error) {
          return ctx.reply(`Can't ${on ? 'protect' : 'unprotect'} it: ${(error as Error).message}`);
        }
        if (!id) return ctx.reply(`Can't ${on ? 'protect' : 'unprotect'} it: its package.json can't be read, so it has no id.`);
      }
      if (!(await setProtected(id, on ? who(ctx) : null))) {
        return ctx.reply(`${code(id)} ${on ? 'is already' : "isn't"} protected.`);
      }
      await record(ctx, on ? 'plugin.protect' : 'plugin.unprotect', id);
      log.notice(`Plugin ${id} ${on ? 'protected' : 'unprotected'} by ${who(ctx)}`);
      return ctx.reply(
        on
          ? `Protected ${code(id)}: only bot root can start, stop or configure it now.`
          : `Unprotected ${code(id)}: bot admins can start, stop and configure it again.`,
      );
    },
  };
}

const remove: Command = {
  name: 'remove',
  description:
    'Delete a plugin repo; its plugins are disabled (their data is kept). Running ones get 30s to finish; --force cuts them off at once.',
  options: [
    { name: 'repo', type: 'string', description: `The repo's name (see root plugins repos)` },
    { name: 'force', type: 'bool', required: false, description: "Don't wait for its plugins to finish" },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const name = ctx.options.repo as string;
    const force = ctx.options.force === true;
    const repo = (await listRepos()).find((r) => r.name === name);
    if (!repo) return ctx.reply(`No managed repo called ${code(name)}. See \`${ctx.prefix}root plugins repos\`.`);
    const { ok, prompt } = await confirm(
      ctx,
      `Remove **${name}** and its plugins (${repo.plugins.map((p) => `\`${p.path}\``).join(', ') || 'none'})?${force ? ' Running ones are cut off at once (**--force**).' : ''}`,
    );
    if (!ok) return prompt.edit({ content: 'Cancelled.' });
    const unclean: string[] = [];
    await removeRepo(name, async (paths) => {
      if (!force && paths.some((p) => plugins.some((l) => l.path === p)))
        await prompt.edit({ content: `Removing **${name}**: waiting up to ${timeouts.grace / 1000}s for its plugins to finish…` });
      // All at once: each gets the whole grace, not a share of it.
      await Promise.all(
        paths.map(async (path) => {
          // From the scan: a stopped plugin isn't loaded, but its settings are declared.
          const id = repo.plugins.find((p) => p.path === path)?.id ?? plugins.find((p) => p.path === path)?.meta.id;
          const { problem } = await unloadPlugin(path, { force });
          forgetPlugin(path, id);
          if (problem) unclean.push(`\`${path}\` (${problem})`);
        }),
      );
    });
    log.notice(`Plugin repo ${name} removed by ${who(ctx)}${force ? ' (--force)' : ''}`);
    await record(ctx, 'repo.remove', name, force ? { force } : undefined);
    // A plugin that didn't stop cleanly may still load files from the deleted folder.
    const note = unclean.length
      ? ` These didn't stop cleanly and may still be running: ${unclean.join(', ')}. Restart the bot (\`${ctx.prefix}root restart\`) to end them.`
      : '';
    await prompt.edit({ content: `Removed **${name}**.${note}` });
  },
};

/** One repo's pending update, for the prompt: the commits, then how its plugins fare afterwards. */
function describeUpdate(u: PendingUpdate) {
  const head = `**${u.name}** \`${u.from.slice(0, 7)}\` → \`${u.to.slice(0, 7)}\``;
  const what = `${u.count} commit${u.count === 1 ? '' : 's'}${u.depsChanged ? ', dependencies changed' : ''}`;
  const commits = u.commits.map((c) => `  • ${code(c, 100)}`);
  if (u.count > u.commits.length) commits.push(`  • …and ${u.count - u.commits.length} more`);
  const after = compatList(u.plugins).replace(/^ {2}/gm, '    ');
  return `${head} (${what})\n${commits.join('\n')}\n  After the update:\n${after}`;
}

/**
 * One line per plugin whose declared settings change in the update (added, removed, newly required), and for
 * an enabled one that will lack a newly required setting, that it won't load until it's set, and where.
 */
export async function describeSettingsChanges(pending: PendingUpdate[], enabled: Set<string>, prefix: string) {
  const lines: string[] = [];
  // The short form, for a prompt that can't hold the full one: what blocks loading stays, the rest is counted.
  const blocking: string[] = [];
  let changed = 0;
  for (const u of pending) {
    for (const p of u.plugins) {
      if (!p.meta) continue;
      const was = u.before.find((b) => b.path === p.path)?.meta;
      // Its declared id changes (and root gave it none): its settings and data stay under the old one.
      if (was && was.id !== p.meta.id) {
        const line = `⚠️ \`${p.path}\` changes its id from \`${was.id}\` to \`${p.meta.id}\`: its settings and data stay under \`${was.id}\`. To keep them, after updating (it starts under \`${p.meta.id}\` once, with an empty config file): \`${prefix}root plugins id ${p.path} ${was.id}\`.`;
        lines.push(line);
        blocking.push(line);
      }
      const change = await settingsChange(was, p.meta, prefix);
      if (!change) continue;
      const names = (ks: string[]) => ks.map((k) => `\`${k}\``).join(', ');
      const what = [
        change.added.length ? `added ${names(change.added)}` : '',
        change.removed.length ? `removed ${names(change.removed)}` : '',
        change.required.length ? `now required: ${names(change.required)}` : '',
        ...change.groups.map((g) => `now required: one of ${g.map((k) => `\`${k}\``).join(' / ')}`),
      ].filter(Boolean);
      lines.push(`⚙️ \`${p.path}\` settings: ${what.join(' · ')}`);
      changed++;
      if (change.missing && enabled.has(p.path)) {
        lines.push(`  ⚠️ It won't load after the update until they're set: ${change.missing}`);
        blocking.push(`⚠️ \`${p.path}\` won't load after the update until they're set: ${change.missing}`);
      }
    }
  }
  const short = [...(changed ? [`⚙️ Settings change in ${changed} plugin(s).`] : []), ...blocking].join('\n');
  return { full: lines.join('\n'), short };
}

const update: Command = {
  name: 'update',
  description: 'Fetch plugin repos (all, or one), show the new commits, and apply them after you confirm.',
  usage: '[repo]',
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const [name] = ctx.args;
    let preview: Awaited<ReturnType<typeof previewUpdates>>;
    try {
      preview = await previewUpdates(name);
    } catch (error) {
      return ctx.reply(`Couldn't check for updates: ${(error as Error).message}`);
    }
    const { pending } = preview;
    // Repos that couldn't be checked are reported, and don't stop the others from updating.
    const unchecked = preview.failed.map((f) => `⚠️ **${f.name}** couldn't be checked: ${f.error}`).join('\n');
    if (!pending.length) {
      if (unchecked) return ctx.reply(`${unchecked}\nNothing else to update.`);
      return ctx.reply(name ? `${code(name)} is up to date.` : 'All plugin repos are up to date.');
    }
    // Enabled plugins whose lockfile changes in this update: confirming approves the new lockfiles.
    const enabled = await enabledPaths();
    const toApprove = (
      await Promise.all(
        pending
          .flatMap((u) => u.plugins)
          .filter((p) => p.deps && enabled.has(p.path))
          .map(async (p) => ((await isApproved(p.path, p.deps!.lockHash)) ? null : p)),
      )
    ).filter((p) => p !== null);
    const depsNote = toApprove.map((p) => describeDeps(p.path, p.deps!)).join('\n');
    const summary = pending.map(describeUpdate).join('\n');
    const settings = await describeSettingsChanges(pending, enabled, ctx.prefix);
    // Within one message: the commits are cut first. What ✅ approves (the dependencies) and the question stay
    // whole; the settings note stays whole if it fits beside them, else its short form (what blocks loading),
    // else that is cut after the commits.
    const approves = depsNote ? `\n\n${depsNote}\n✅ also approves these dependencies.` : '';
    const shown = (end: string) => {
      const kept = `${approves}${end}`;
      const fits = (note: string) => note.length + kept.length + 300 <= PROMPT_MAX; // room for a few commits
      const note = fits(settings.full) ? settings.full : fits(settings.short) ? settings.short : null;
      if (note === null) return fitMessage(`${summary}\n\n${settings.short}`, kept, PROMPT_MAX);
      return fitMessage(summary, `${note ? `\n\n${note}` : ''}${kept}`, PROMPT_MAX);
    };
    const { ok, prompt } = await confirm(ctx, shown(`${unchecked ? `\n\n${unchecked}` : ''}\n\nApply and restart?`));
    if (!ok) return prompt.edit({ content: shown(`${unchecked ? `\n\n${unchecked}` : ''}\n\nCancelled; nothing changed.`) });
    await prompt.edit({ content: shown('\n\nUpdating…') });
    const { applied, failed } = await applyUpdates(pending, who(ctx));
    const failures = failed.map((f) => `⛔ **${f.name}** not updated (kept the old commit): ${f.error}`).join('\n');
    if (!applied.length) return prompt.edit({ content: shown(`\n\n${failures}\nNothing changed; not restarting.`) });
    for (const u of applied) await record(ctx, 'repo.update', u.name, { from: u.from, to: u.to });
    // Installed by the loader after the restart.
    for (const p of toApprove.filter((p) => applied.some((u) => u.name === p.path.split('/')[0]))) {
      await approve(p.path, p.deps!.lockHash, who(ctx));
      await record(ctx, 'plugin.approve', p.path, { lockHash: p.deps!.lockHash, packages: p.deps!.total, scripts: p.deps!.allowed });
      log.notice(`Dependencies of ${p.path} approved by ${who(ctx)} (with the update)`);
    }
    log.notice(`Plugin repos updated by ${who(ctx)}`, {
      updates: applied.map((u) => `${u.name} ${u.from.slice(0, 7)}..${u.to.slice(0, 7)}`),
      ...(failed.length ? { failed: failed.map((f) => f.name) } : {}),
    });
    await prompt.edit({ content: shown(`\n\n${failures ? `${failures}\n` : ''}Updated. Restarting…`) });
    await restart('plugin repos updated');
  },
};

const restartCmd: Command = {
  name: 'restart',
  description: 'Restart the bot (reloads all plugins).',
  run: async (ctx) => {
    log.notice(`Restart requested by ${who(ctx)}`);
    await record(ctx, 'bot.restart', '');
    await ctx.reply('Restarting…');
    await restart(`requested by ${ctx.user.username}`);
  },
};

const debug: Command = {
  name: 'debug',
  description: 'Show or toggle debug mode: debug logs, error details in replies, guardrails off. Stored in the database.',
  usage: '[on|off]',
  run: async (ctx) => {
    const [mode] = ctx.args;
    let note = '';
    if (mode === 'on' || mode === 'off') {
      if (resolve('core', 'debug').source === 'env') {
        // BITBOT_DEBUG is set in the environment, which wins over the database: override for this run only.
        setDebug(mode === 'on');
        note = ` (BITBOT_DEBUG is set in the environment, so this lasts until the next restart)`;
      } else {
        await setSetting('core', 'debug', mode, who(ctx)); // a database error goes to the error handler
        setDebug(null);
      }
      refreshStatus(ctx.client); // status shows "DEBUG: commit …" while debug is on
      log.notice(`Debug mode turned ${mode} by ${who(ctx)}`);
      await record(ctx, 'setting.set', 'core.debug', { value: mode === 'on', untilRestart: !!note });
    }
    return ctx.reply(
      `Debug mode is **${isDebug() ? 'on' : 'off'}**${isDebug() ? ': debug logs shown, error details included in replies.' : '.'}${note}`,
    );
  },
};

const helpPage: Command = {
  name: 'helppage',
  description: 'Regenerate the web help page (core help_page_path) from the loaded plugins.',
  run: async (ctx) => {
    if (!coreSettings.helpPagePath()) {
      return ctx.reply(`No help page configured. Set it with \`${ctx.prefix}admin config set core help_page_path public/help.html\`.`);
    }
    const written = await writeHelpPage(ctx.client.user?.username ?? 'Bot');
    if (!written) return ctx.reply("Couldn't write the help page; check the logs.");
    const url = coreSettings.helpUrl();
    return ctx.reply(`Help page written to \`${written}\`${url ? `: ${url}` : '.'}`);
  },
};

/** The !root group. Exported so plugins' root commands can be mounted under it. */
export const rootGroup: Command = {
  name: 'root',
  description: 'Bot root: plugins, restarts, debug mode.',
  requiredRole: 'root',
  subcommands: [
    {
      name: 'plugins',
      description: 'Inspect, enable and disable plugins; manage plugin repos.',
      subcommands: [
        pluginsList,
        pluginsInfo,
        repos,
        add,
        enable,
        approveCmd,
        disable,
        update,
        remove,
        protection(true),
        protection(false),
        idCommand,
      ],
    },
    restartCmd,
    debug,
    helpPage,
  ],
};

export const rootModule: Module = {
  id: 'root',
  title: 'Root',
  description: 'Changes to the bot itself (bot root only).',
  commands: [rootGroup],
};
