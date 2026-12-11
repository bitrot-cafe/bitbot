import { EmbedBuilder } from '@fluxerjs/core';
import { recorder, sourceLabel, who } from './admin-util.js';
import { clip, code, plain } from './text.js';
import { recentAudit } from './audit.js';
import { createLogger } from './logger.js';
import type { Command } from './plugin.js';
import { plugins, type Module } from './registry.js';
import { pluginsGroup, protectionRefusal } from './operate.js';
import { findPluginFolders, protectedIds, type PluginFolder } from './repos.js';
import { hasRole } from './roles.js';
import {
  configFileName,
  definitionsOf,
  describeScope,
  missingRequired,
  missingSettings,
  resolve,
  scopes,
  setSetting,
  unsetSetting,
} from './settings.js';
import { setStatusTemplate } from './status.js';

/*
 * !admin: running the bot day to day (settings, status, the audit log). Admin role or above, inherited
 * from the group. Root-only settings are refused here unless the caller is root. Plugin commands that
 * require the admin role are mounted here too.
 */

const log = createLogger('admin');
const record = recorder('admin');

const status: Command = {
  name: 'status',
  description: 'Set the bot status (placeholders {prefix}, {guilds}), or reset it to the default. Stored in the database.',
  usage: '<text|reset>',
  run: async (ctx) => {
    const rest = ctx.rest;
    if (!rest) return ctx.usage();
    const text = rest === 'reset' ? null : rest;
    try {
      const shown = await setStatusTemplate(ctx.client, text, who(ctx));
      log.notice(`Status ${text === null ? 'reset' : 'changed'} by ${who(ctx)}`, { status: shown });
      await record(ctx, text === null ? 'setting.unset' : 'setting.set', 'core.status', text === null ? {} : { value: text });
      return ctx.reply(`Status set to: ${code(shown)}${text === null ? ' (default)' : ''}`);
    } catch (error) {
      return ctx.reply(`Couldn't change it: ${(error as Error).message}`);
    }
  },
};

/**
 * Root-only settings (immunity: an admin can't change what's reserved for root), and every setting of a
 * plugin root protected. Throws a readable reason.
 */
async function checkRootOnly(ctx: { user: Parameters<typeof hasRole>[0] }, scope: string, key: string) {
  if (definitionsOf(scope)[key]?.rootOnly && !(await hasRole(ctx.user, 'root'))) {
    throw new Error(`${scope}.${key} can only be changed by bot root`);
  }
  const refusal = scope === 'core' ? null : await protectionRefusal(ctx.user, scope, 'change its settings');
  if (refusal) throw new Error(refusal);
}

/**
 * A scope's title: "<bot name>'s global settings" for core, else its plugin's (the loaded one's, or the
 * folder's for one that isn't loaded), unless that's just its id.
 */
function scopeTitle(scope: string, client: { user?: { username: string } | null }, folders: PluginFolder[]) {
  if (scope === 'core') return `${client.user?.username ?? 'The bot'}'s global settings`;
  const title = plugins.find((p) => p.meta.id === scope)?.meta.title ?? folders.find((f) => f.id === scope)?.title;
  return title && title !== scope ? title : undefined;
}

/** A plugin scope whose plugin isn't loaded (declared for a plugin blocked by a missing setting). */
const notLoaded = (scope: string) => scope !== 'core' && !plugins.some((p) => p.meta.id === scope);

const config: Command = {
  name: 'config',
  description: 'Show settings: all scopes, or one scope (core, or a plugin by its id).',
  usage: '[scope]',
  botPermissions: ['EmbedLinks'],
  run: async (ctx) => {
    const [scope] = ctx.args;
    const [prot, folders] = await Promise.all([protectedIds(), findPluginFolders()]);
    if (!scope) {
      const all = scopes();
      const embed = new EmbedBuilder().setTitle(`Settings: ${all.length} scope${all.length === 1 ? '' : 's'}`).setFooter({
        text: `${all.some((x) => prot.has(x)) ? '🛡️ protected: root only · ' : ''}${ctx.prefix}admin config <scope> for details`,
      });
      // One line per scope, a blank line apart (Fluxer packs fields, and dense lines, with no gap). Plugins
      // without settings are listed together at the end.
      const label = (s: string) => {
        const title = scopeTitle(s, ctx.client, folders);
        return `${prot.has(s) ? '🛡️ ' : ''}**${s}**${title ? ` (${clip(title, 100)})` : ''}`;
      };
      const withSettings = all.filter((s) => describeScope(s).length);
      const without = all.filter((s) => !describeScope(s).length);
      const lines = withSettings.map((s) => {
        const count = describeScope(s).length;
        const missing = missingRequired(s);
        return [
          `${missing.length ? '⚠️ ' : ''}${label(s)}`,
          notLoaded(s) ? 'not loaded' : '',
          `${count} setting${count === 1 ? '' : 's'}`,
          missing.length ? `missing: ${missing.map((k) => `\`${k}\``).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
      });
      if (without.length) lines.push(`**Plugins without settings**\n${without.map((s) => `- ${label(s)}`).join('\n')}`);
      embed.setDescription(clip(lines.join('\n\n'), 4000));
      return ctx.reply({ embeds: [embed] });
    }
    if (!scopes().includes(scope)) return ctx.reply(`No settings scope ${code(scope)}. See \`${ctx.prefix}admin config\`.`);
    const settings = describeScope(scope);
    const missing = settings.filter((s) => s.missing).length;
    const title = scopeTitle(scope, ctx.client, folders);
    // "Breakbot's global settings (core)"; "Settings: Add Emote (addemote)" for a plugin.
    const heading = title ? `${clip(title, 100)} (${scope})` : scope;
    const embed = new EmbedBuilder().setTitle(scope === 'core' ? heading : `Settings: ${heading}`);
    // One block per setting in the description, a blank line apart: Fluxer packs fields with no gap between them.
    const blocks: string[] = [];
    let length = 0;
    for (const s of settings) {
      const value = s.display === undefined ? '—' : code(s.display, 200);
      const tags = [
        sourceLabel(s),
        s.def.secret ? 'secret' : '',
        s.def.restart ? 'restart to apply' : '',
        s.def.rootOnly ? 'root only' : '',
        s.source === 'env' ? code(s.envName) : '',
        s.source === 'file' ? code(configFileName(scope)) : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const block = `${s.missing ? '⚠️ ' : ''}**${s.key}** · ${value} · ${tags}\n*${plain(s.def.description)}*`;
      if (length + block.length > 3800) break;
      blocks.push(block);
      length += block.length + 2;
    }
    const notes = [
      missing ? `⚠️ ${missing} required setting${missing === 1 ? '' : 's'} not set` : '',
      notLoaded(scope) ? `Not loaded: \`${ctx.prefix}admin plugins start ${scope}\` loads it once its required settings are set.` : '',
      prot.has(scope) ? '🛡️ Protected: only bot root can change these.' : '',
      blocks.length < settings.length ? `Showing ${blocks.length} of ${settings.length}.` : '',
      settings.length ? '' : 'This scope has no settings.',
    ].filter(Boolean);
    embed.setDescription([...notes, ...blocks].join('\n\n'));
    embed.setFooter({ text: `${ctx.prefix}admin config set ${scope} <key> <value> · ${ctx.prefix}admin config unset ${scope} <key>` });
    return ctx.reply({ embeds: [embed] });
  },
  subcommands: [
    {
      name: 'set',
      description: "Store a setting (not secrets: the core's come from the environment or *_FILE, a plugin's from config/<id>.yaml).",
      options: [
        { name: 'scope', type: 'string', description: 'core, or a plugin by its id' },
        { name: 'key', type: 'string', description: 'The setting' },
        {
          name: 'value',
          type: 'string',
          rest: true,
          description: 'Its new value (quotes around it are dropped; --value for one starting with --)',
        },
      ],
      run: async (ctx) => {
        const { scope, key } = ctx.options as { scope: string; key: string };
        // The rest of the text, spacing kept. One pair of matching outer quotes is dropped, so
        // `set core status "{prefix}help | hi"` stores the text, not the quotes.
        const value = (ctx.options.value as string).replace(/^(["'])([\s\S]*)\1$/, '$2');
        if (!value) return ctx.usage();
        try {
          await checkRootOnly(ctx, scope, key);
          const stored = await setSetting(scope, key, value, who(ctx));
          log.notice(`Setting ${scope}.${key} changed by ${who(ctx)}`, { value: String(stored) });
          await record(ctx, 'setting.set', `${scope}.${key}`, { value: stored });
          // Never loaded as a side effect of a setting: say how to start it.
          const next = notLoaded(scope) ? ` \`${scope}\` isn't running: \`${ctx.prefix}admin plugins start ${scope}\` loads it.` : '';
          return ctx.reply(`Set **${scope}.${key}** to ${code(String(stored))}.${next}`);
        } catch (error) {
          return ctx.reply(`Couldn't set it: ${(error as Error).message}`);
        }
      },
    },
    {
      name: 'unset',
      description: 'Remove a stored setting (back to its default; a required one blocks the plugin until set again).',
      usage: '<scope> <key>',
      run: async (ctx) => {
        const [scope, key] = ctx.args;
        if (!scope || !key) return ctx.usage();
        try {
          await checkRootOnly(ctx, scope, key);
          await unsetSetting(scope, key);
          log.notice(`Setting ${scope}.${key} reset by ${who(ctx)}`);
          await record(ctx, 'setting.unset', `${scope}.${key}`);
          // A required setting: nothing to go back to. A running plugin keeps going; the next load is blocked.
          const { keys, groups } = missingSettings(scope);
          if (keys.includes(key) || groups.some((g) => g.includes(key))) {
            const running = plugins.some((p) => p.meta.id === scope);
            const when = running ? "after a restart until it's set again (it keeps running until then)" : "until it's set again";
            return ctx.reply(`Removed **${scope}.${key}**. It's required, so ${code(scope)} won't load ${when}.`);
          }
          return ctx.reply(
            `Removed **${scope}.${key}**; it's back to ${resolve(scope, key).source === 'env' ? 'the environment value' : 'its default'}.`,
          );
        } catch (error) {
          return ctx.reply(`Couldn't unset it: ${(error as Error).message}`);
        }
      },
    },
  ],
};

const auditCmd: Command = {
  name: 'audit',
  description: 'The most recent entries in the audit log (who changed what), newest first.',
  usage: '[count]',
  run: async (ctx) => {
    const [n] = ctx.args;
    const rows = await recentAudit({ limit: Number(n) || 15 });
    if (!rows.length) return ctx.reply('The audit log is empty.');
    const lines = rows.map((r) => {
      const when = `<t:${Math.floor(Date.parse(r.at) / 1000)}:R>`;
      const by = r.actor ? `${r.actor}` : 'the bot';
      const where = r.guild_id ? ` · guild \`${r.guild_id}\`` : '';
      return `${when} **${by}** ${r.source}/\`${r.action}\`${r.target ? ` \`${r.target}\`` : ''}${where}`;
    });
    // Keep under the message length limit.
    let text = '';
    for (const line of lines) {
      if (text.length + line.length > 1900) break;
      text += `${line}\n`;
    }
    return ctx.reply(text);
  },
};

/** The !admin group. Exported so plugins' admin commands can be mounted under it. */
export const adminGroup: Command = {
  name: 'admin',
  description: 'Bot administration: settings, status, audit log, running plugins.',
  requiredRole: 'admin',
  subcommands: [config, status, auditCmd, pluginsGroup],
};

export const adminModule: Module = {
  id: 'admin',
  title: 'Admin',
  description: 'Bot administration (bot admins and root).',
  commands: [adminGroup],
};
