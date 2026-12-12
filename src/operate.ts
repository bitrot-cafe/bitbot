import { EmbedBuilder } from '@fluxerjs/core';
import { recorder, who } from './admin-util.js';
import { confirm } from './confirm.js';
import { loadedBefore, loadLate, STOPPED, timeouts, unloadPlugin } from './loader.js';
import { coreSettings } from './core-settings.js';
import { createLogger } from './logger.js';
import type { Command, CommandContext } from './plugin.js';
import { disabledPlugins, plugins } from './registry.js';
import {
  enabledPaths,
  enabledPlugins,
  findPlugin,
  findPluginFolders,
  protectedIds,
  setStopped,
  stoppedPlugins,
  type PluginFolder,
} from './repos.js';
import { hasRole, type Who } from './roles.js';
import { clip, code, plain } from './text.js';

/*
 * Plugin operations (0.6.3). Root decides what code may run (enable, disable, protect); admins operate it:
 * `!admin plugins` lists the enabled plugins, `start` loads one that isn't loaded, `stop` takes it out of the
 * running bot (soft stop, loader.ts) until it's started again. A protected plugin is root's to start, stop
 * and configure.
 */

const log = createLogger('admin');
const record = recorder('admin');

/** "alice (123…)" → "alice", for display. */
const nameOf = (by: string | null) => (by ? by.replace(/ \(\d+\)$/, '') : 'the bot');
const when = (at: string) => `<t:${Math.floor(Date.parse(at) / 1000)}:R>`;

/**
 * Whether the caller may operate (start, stop, configure) a plugin id: anyone with the admin role, unless
 * root protected it. Returns the refusal, or null.
 */
export async function protectionRefusal(user: Who, id: string | undefined, what: string) {
  if (!id || !(await protectedIds()).has(id) || (await hasRole(user, 'root'))) return null;
  return `${code(id)} is protected: only bot root can ${what}`;
}

/** A plugin's id: from disk, or (package.json unreadable now) from the loaded plugin, so protection holds. */
const idOf = (folder: PluginFolder) => folder.id ?? plugins.find((p) => p.path === folder.path)?.meta.id;

/** One enabled plugin's state, for `!admin plugins` and root's list/info. `full`: the whole reason (info). */
export function stateOf(
  path: string,
  { stopped, isProtected, full = false }: { stopped?: { at: string; by: string | null }; isProtected: boolean; full?: boolean },
) {
  const loaded = plugins.some((p) => p.path === path);
  const base = loaded
    ? `${STATE.running} running`
    : stopped
      ? `${STATE.stopped} stopped by ${plain(nameOf(stopped.by), 100)} ${when(stopped.at)}`
      : `${STATE.failed} not loaded: ${clip(disabledPlugins.find((d) => d.path === path && d.reason !== STOPPED)?.reason ?? 'restart to load it', full ? 900 : 200)}`;
  return `${base}${isProtected ? ' · 🛡️ protected' : ''}`;
}

/** The enabled plugin `query` names, or why not (a reply). */
async function enabledPlugin(ctx: CommandContext, query: string): Promise<PluginFolder | string> {
  let folder: PluginFolder;
  try {
    folder = await findPlugin(query, undefined, ctx.prefix, 'admin plugins');
  } catch (error) {
    return (error as Error).message;
  }
  if (!(await enabledPaths()).has(folder.path)) return `${code(folder.path)} isn't enabled; a bot root enables it.`;
  return folder;
}

/** The plugin states, one emoji each (also `root plugins list`). 🛡️ marks protection, which isn't a state. */
export const STATE = { running: '🟢', stopped: '⚫', failed: '🔴', available: '⚪' } as const;

const list: Command = {
  name: 'list',
  description: 'Every plugin by state: running, stopped, failed (and why), then the available ones.',
  botPermissions: ['EmbedLinks'],
  run: async (ctx) => {
    // `!admin plugins stpo x` lands here: say so rather than show the list as if it worked.
    if (ctx.args.length) return ctx.usage(`\`${ctx.prefix}admin plugins start|stop <plugin>\` starts or stops one.`);
    const [folders, enabled, prot] = await Promise.all([findPluginFolders(), enabledPlugins(), protectedIds()]);
    // Named by id (what admins type); by path when the id is shared, or there's no folder to read it from.
    const ids = folders.map((f) => f.id);
    const idOf = (path: string) => {
      const f = folders.find((x) => x.path === path);
      return f?.id && ids.filter((id) => id === f.id).length === 1 ? f.id : path;
    };
    const shield = (path: string) => (prot.has(folders.find((f) => f.path === path)?.id ?? '') ? '🛡️ ' : '');
    const line = (emoji: string, path: string, extra = '') => {
      const f = folders.find((x) => x.path === path);
      const id = idOf(path);
      const declares = f?.meta?.declaredId ? ` (declares \`${f.meta.declaredId}\`)` : '';
      const name = f?.title && f.title !== id ? `**${plain(f.title, 100)}** · \`${id}\`${declares}` : `**\`${id}\`**${declares}`;
      return `${emoji} ${shield(path)}${name}${extra ? ` · ${extra}` : ''}`;
    };

    const sections: { title: string; lines: string[] }[] = [
      { title: 'Running', lines: [] },
      { title: 'Stopped', lines: [] },
      { title: 'Failed', lines: [] },
    ];
    const [running, stopped, failed] = sections;
    for (const [path, mark] of [...enabled].sort(([a], [b]) => a.localeCompare(b))) {
      if (plugins.some((p) => p.path === path)) running!.lines.push(line(STATE.running, path));
      else if (mark) stopped!.lines.push(line(STATE.stopped, path, `by ${plain(nameOf(mark.by), 100)}, ${when(mark.at)}`));
      else {
        const reason =
          disabledPlugins.find((d) => d.path === path && d.reason !== STOPPED)?.reason ??
          (folders.some((f) => f.path === path) ? 'restart to load it' : 'enabled, but not found');
        failed!.lines.push(line(STATE.failed, path, clip(reason, 200)));
      }
    }
    const available = folders.filter((f) => !enabled.has(f.path)).map((f) => f.path);
    available.sort((a, b) => idOf(a).localeCompare(idOf(b)));

    // One line per plugin, a blank line between sections (Fluxer packs dense blocks with no gap).
    const blocks = sections.filter((s) => s.lines.length).map((s) => `**${s.title}**\n${s.lines.join('\n')}`);
    if (available.length) {
      const heading = '**Available** (a bot root enables these)';
      blocks.push(
        coreSettings.pluginsList() === 'brief'
          ? `${heading}: ${available.map((p) => `${shield(p)}\`${idOf(p)}\``).join(', ')}`
          : `${heading}\n${available.map((p) => line(STATE.available, p)).join('\n')}`,
      );
    }
    const counts = [
      `${running!.lines.length} running`,
      stopped!.lines.length ? `${stopped!.lines.length} stopped` : '',
      failed!.lines.length ? `${failed!.lines.length} failed` : '',
    ].filter(Boolean);
    const embed = new EmbedBuilder()
      .setTitle(`Plugins: ${counts.join(' · ')}`)
      .setDescription(fitLines(blocks.join('\n\n') || 'No plugins found.', 4000))
      .setFooter({ text: `🛡️ protected: root only · ${ctx.prefix}admin plugins start|stop <plugin>` });
    return ctx.reply({ embeds: [embed] });
  },
};

/** Cut text at a line break to fit `max`, saying how many lines were left out. */
function fitLines(text: string, max: number) {
  if (text.length <= max) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let length = 0;
  for (const l of lines) {
    if (length + l.length + 1 > max - 40) break;
    kept.push(l);
    length += l.length + 1;
  }
  return `${kept.join('\n')}\n…and ${lines.length - kept.length} more lines`;
}

const start: Command = {
  name: 'start',
  description: "Start an enabled plugin that isn't running (stopped, or not loaded earlier). Not for protected plugins (root only).",
  options: [{ name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' }],
  run: async (ctx) => {
    const found = await enabledPlugin(ctx, ctx.options.plugin as string);
    if (typeof found === 'string') return ctx.reply(`Can't start it: ${found}`);
    const { path } = found;
    const refusal = await protectionRefusal(ctx.user, idOf(found), 'start or stop it');
    if (refusal) return ctx.reply(`Can't start it: ${refusal}.`);
    const stopped = (await stoppedPlugins()).get(path);
    if (plugins.find((p) => p.path === path)?.load.stopping)
      return ctx.reply(`\`${path}\` is being stopped; start it again once that's done.`);
    if (plugins.some((p) => p.path === path)) {
      // Marked stopped while still loaded (its restart didn't happen): starting just clears the mark.
      if (stopped) {
        await setStopped(path, null);
        await record(ctx, 'plugin.start', path, { loaded: true });
        log.notice(`Plugin ${path} started by ${who(ctx)} (it was still running)`);
      }
      return ctx.reply(`\`${path}\` is already running.`);
    }
    await ctx.typing().catch(() => {});
    if (stopped) await setStopped(path, null);
    const failed = await loadLate(found, ctx.client);
    if (failed?.refused && stopped) {
      // It can't run next to what's loaded: left unstopped, the next restart would refuse both sides of the
      // clash. Put it back as it was.
      await setStopped(path, stopped.by);
      return ctx.reply(`Not started: \`${path}\` clashes with what's running: ${failed.reason}. It stays stopped.`);
    }
    await record(ctx, 'plugin.start', path, failed ? { loaded: false, reason: failed.reason } : { loaded: true });
    log.notice(`Plugin ${path} started by ${who(ctx)}${failed ? `, but it didn't load: ${failed.reason}` : ''}`);
    if (failed) {
      return ctx.reply(
        `${stopped ? `\`${path}\` isn't stopped anymore, but it` : `\`${path}\``} didn't load: ${failed.reason}${failed.waiting || failed.blocked ? '' : '.'}`,
      );
    }
    // Started again in this process: the module in memory ran, so edits to its code need a restart.
    const old = found.source === 'local' && loadedBefore(path, 2) ? ' (Code changes since the bot started need a restart.)' : '';
    return ctx.reply(`Started \`${path}\`. \`${ctx.prefix}help ${found.id}\` shows its commands.${old}`);
  },
};

const stop: Command = {
  name: 'stop',
  description:
    'Stop a running plugin (in every guild) until someone starts it again. It gets 30s to finish what it is doing; --force cuts it off at once.',
  options: [
    { name: 'plugin', type: 'string', description: 'The plugin (id, folder name or path)' },
    { name: 'force', type: 'bool', required: false, description: "Don't wait for it to finish (for a misbehaving plugin)" },
  ],
  botPermissions: ['AddReactions'],
  run: async (ctx) => {
    const found = await enabledPlugin(ctx, ctx.options.plugin as string);
    if (typeof found === 'string') return ctx.reply(`Can't stop it: ${found}`);
    const { path } = found;
    const force = ctx.options.force === true;
    const refusal = await protectionRefusal(ctx.user, idOf(found), 'start or stop it');
    if (refusal) return ctx.reply(`Can't stop it: ${refusal}.`);
    const loaded = plugins.some((p) => p.path === path);
    const already = (await stoppedPlugins()).has(path);
    // Only root gets here for a protected plugin; say so, so it's a conscious choice.
    const shield =
      found.id && (await protectedIds()).has(found.id)
        ? `\n\n⚠️ 🛡️ **\`${found.id}\` is protected.** Once it's stopped, **only bot root can start it again**: admins can't.`
        : '';
    if (!loaded) {
      if (already) return ctx.reply(`\`${path}\` is already stopped.`);
      // Nothing is running: it just won't load at the next start.
      await setStopped(path, who(ctx));
      await record(ctx, 'plugin.stop', path, { loaded: false });
      log.notice(`Plugin ${path} stopped by ${who(ctx)} (it wasn't running)`);
      return ctx.reply(
        `Stopped \`${path}\`; it wasn't running. It won't load until \`${ctx.prefix}admin plugins start ${path}\`.${shield}`,
      );
    }
    const { ok, prompt } = await confirm(
      ctx,
      `Stop \`${path}\` in every guild until it's started again?${force ? " **--force**: it's cut off at once, without finishing what it's doing." : ''}${shield}`,
    );
    if (!ok) return prompt.edit({ content: 'Cancelled.' });
    // Root may have protected it while the prompt waited.
    const late = await protectionRefusal(ctx.user, idOf(found), 'start or stop it');
    if (late) return prompt.edit({ content: `Not stopped: ${late}.` });
    // The mark first: if the bot dies while it winds down, it comes back without it.
    if (!(await setStopped(path, who(ctx)))) return prompt.edit({ content: `\`${path}\` isn't enabled anymore.` });
    await record(ctx, 'plugin.stop', path, { loaded: true, ...(force ? { force } : {}) });
    log.notice(`Plugin ${path} stopped by ${who(ctx)}${force ? ' (--force)' : ''}`);
    if (!force)
      await prompt.edit({ content: `Stopping \`${path}\`: waiting up to ${timeouts.grace / 1000}s for it to finish what it's doing…` });
    const { problem } = await unloadPlugin(path, { force, stoppedReason: STOPPED });
    return prompt.edit({ content: stoppedText(path, problem, ctx.prefix) });
  },
};

/** The reply after a stop (or disable): whether it ended cleanly, and what that means for starting it again. */
export function stoppedText(path: string, problem: string | undefined, prefix: string, what = 'Stopped') {
  if (!problem) return `${what} \`${path}\`.`;
  return `${what} \`${path}\`, but not cleanly: ${problem}. Its work may still be running, so it can't start again until the bot restarts (\`${prefix}root restart\`).`;
}

/** `!admin plugins`: the list, and start/stop. */
export const pluginsGroup: Command = {
  name: 'plugins',
  description: 'The plugins and their state; start or stop an enabled one.',
  botPermissions: ['EmbedLinks'],
  run: (ctx) => list.run!(ctx),
  subcommands: [list, start, stop],
};
