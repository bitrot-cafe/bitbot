import { EmbedBuilder } from '@fluxerjs/core';
import { build } from './build.js';
import { humanDuration } from './cooldown.js';
import { adminGroup, adminModule } from './admin.js';
import { rootGroup, rootModule } from './root.js';
import { coreSettings } from './core-settings.js';
import { aliasesOf, sections, usageLine, whoCanUse } from './help.js';
import { describeOptions } from './options.js';
import { clip, code } from './text.js';
import { checkAccess } from './permissions.js';
import type { Command } from './plugin.js';
import { type BotCommand, commands, modules, mounts, plugins, resolveCommand } from './registry.js';
import { API_VERSION } from './version.js';

/*
 * The core's own commands, and the modules shown in help. Plugin loading is in loader.ts, which doesn't
 * import this file (or root.ts / admin.ts), so root.ts can use the loader without an import cycle.
 */

// ---- Core commands --------------------------------------------------------------------------------

const help: Command = {
  name: 'help',
  description: "List commands, or show a plugin's commands or one command's details.",
  usage: '[plugin | command]',
  botPermissions: ['EmbedLinks'],
  cooldown: 0, // browsing help (!help, !help access, ...) is normal use
  run: async (ctx) => {
    const query = ctx.rest;
    const prefix = ctx.prefix;
    const line = (c: BotCommand) => usageLine(c, prefix);
    // Only show what the caller can actually use here.
    const usable = async (list: BotCommand[]) => {
      const ok: BotCommand[] = [];
      for (const c of list) if ((await checkAccess(ctx, { ...c, botPermissions: [] })) === null) ok.push(c);
      return ok;
    };
    const all = sections();
    const embed = new EmbedBuilder();
    const helpUrl = coreSettings.helpUrl();
    if (helpUrl) embed.setURL(helpUrl);

    const words = query ? query.split(/\s+/) : [];
    const [first = ''] = words;
    const name = (first.startsWith(prefix) ? first.slice(prefix.length) : first).toLowerCase();
    const resolved = name ? resolveCommand(name, words.slice(1)) : null;
    // A plugin by path (gh-bitrotcafe-bitbotplugins/addemote), id (addemote) or title. Ids are unique: duplicates
    // are disabled at load.
    const section = name ? all.find((s) => s.id === name || s.key === name || s.title.toLowerCase() === name) : undefined;

    // !help <command> [sub...]: details, plus related commands (a group's subcommands, or the rest of its plugin)
    if (resolved) {
      const command = resolved.command;
      const from = all.find((s) => s.commands.some((c) => c.name === command.name || c.name.startsWith(`${command.name} `)));
      const related = (await usable(from?.commands ?? [])).filter(
        (c) => c.name !== command.name && (from?.id !== 'core' || c.name.startsWith(`${command.name} `)),
      );
      embed
        .setTitle(`\`${line(command)}\``)
        .setDescription(command.description)
        .addFields(
          { name: 'From', value: from?.title ?? 'Core', inline: true },
          { name: 'Who can use it', value: whoCanUse(command), inline: true },
        );
      if (command.aliases?.length) {
        embed.addFields({
          name: 'Also as',
          value: aliasesOf(command, prefix)
            .map((a) => `\`${a}\``)
            .join(', '),
          inline: true,
        });
      }
      if (command.options?.length) {
        embed.addFields({ name: 'Options', value: clip(describeOptions(command.options).join('\n'), 1024) });
      }
      if (related.length) {
        embed.addFields({ name: `Also in ${from!.title}`, value: related.map((c) => `\`${line(c)}\``).join('\n') });
      }
      return ctx.reply({ embeds: [embed] });
    }

    // !help <plugin>: that plugin's commands
    if (section) {
      const list = await usable(section.commands);
      embed
        .setTitle(section.title)
        .setDescription(
          [section.description, list.map((c) => `\`${line(c)}\` — ${c.description}`).join('\n') || 'Nothing here you can use.']
            .filter(Boolean)
            .join('\n\n'),
        );
      return ctx.reply({ embeds: [embed] });
    }

    if (query) return ctx.reply(`No command or plugin called ${code(query)}. Try \`${prefix}help\`.`);

    // !help: core commands in full, one line per plugin
    embed.setTitle('Commands').setFooter({ text: `${prefix}help <plugin | command> for more` });
    if (helpUrl) embed.setDescription(`Full list: ${helpUrl}`);
    for (const s of all) {
      const list = await usable(s.commands);
      if (!list.length) continue;
      const value =
        s.id !== 'core'
          ? `${s.description ?? ''}\n\`${prefix}help ${s.key}\` · ${list.length} command${list.length === 1 ? '' : 's'}`.trim()
          : list.map((c) => `\`${line(c)}\` — ${c.description}`).join('\n');
      embed.addFields({ name: s.title, value });
    }
    return ctx.reply({ embeds: [embed] });
  },
};

const about: Command = {
  name: 'about',
  aliases: ['version', 'uptime'],
  description: 'Which bitbot this is: version, uptime, guilds and plugins.',
  botPermissions: ['EmbedLinks'],
  run: async (ctx) => {
    const up = process.uptime();
    const since = Math.floor(Date.now() / 1000 - up);
    const embed = new EmbedBuilder()
      .setTitle(`${ctx.client.user?.username ?? 'bitbot'}`)
      .setDescription('Running [bitbot](https://github.com/bitrot-cafe/bitbot), a plugin-based Fluxer bot (GPL-3.0).')
      .addFields(
        { name: 'Version', value: `\`${build.version}\`${build.commit === 'unknown' ? '' : ` @ \`${build.commit}\``}`, inline: true },
        // <t:…:R> renders as "3 hours ago" in the reader's own time.
        { name: 'Uptime', value: `${humanDuration(Math.floor(up))} (since <t:${since}:R>)`, inline: true },
        { name: 'Guilds', value: String(ctx.client.guilds.size), inline: true },
        { name: 'Plugins', value: `${plugins.length} loaded (API ${API_VERSION}, fluxer.js ${build.fluxer})`, inline: true },
        { name: 'Prefix here', value: `\`${coreSettings.prefix(ctx.guildId)}\``, inline: true },
      );
    return ctx.reply({ embeds: [embed] });
  },
};

modules.push({ id: 'core', title: 'Core', commands: [help, about] }, rootModule, adminModule);
// Aliases aren't keys: lookup finds them, and corePaths includes them, so plugins can't claim them.
for (const command of modules.flatMap((m) => m.commands)) commands.set(command.name, command);
// Plugin commands that require root or admin are mounted under these groups (loader.ts).
mounts.root = rootGroup;
mounts.admin = adminGroup;
