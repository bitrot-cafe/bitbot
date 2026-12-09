// !whoami [@user] — what the bot knows about you (or someone else): identity, bot roles,
// and (in a guild) member info.
import type { PermissionString } from '@fluxerjs/core';
import type { PluginFactory } from 'bitbot';

// Permissions worth calling out; the full list is long and mostly noise.
const NOTABLE: PermissionString[] = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'ManageMessages',
  'ManageExpressions',
  'CreateExpressions',
  'ManageWebhooks',
  'MentionEveryone',
];

const when = (date: Date) => `<t:${Math.floor(date.getTime() / 1000)}:D>`;

const plugin: PluginFactory = (bot) => {
  const { hasStaffFlag, rolesOf, permissionLabel, permissionsIn } = bot;
  const { EmbedBuilder } = bot.fluxer;

  // bot.command: `ctx.options` is typed from `options` (here `user: User | undefined`). The bot parses and
  // looks it up first (a mention or an ID), and answers a wrong one itself, with the usage line.
  const whoami = bot.command({
    name: 'whoami',
    description: 'Show what the bot knows about you (or another user), including access level.',
    options: [{ name: 'user', type: 'user', required: false, description: 'Someone else (a mention or ID)' }],
    botPermissions: ['EmbedLinks'],
    run: async (ctx) => {
      const user = ctx.options.user ?? ctx.user;
      const staff = await hasStaffFlag(user);

      const embed = new EmbedBuilder()
        .setTitle(user.globalName ?? user.username)
        .setThumbnail(user.displayAvatarURL({ size: 256 }))
        .addFields(
          { name: 'Username', value: `${user.username}${user.bot ? ' (bot)' : ''}`, inline: true },
          { name: 'ID', value: `\`${user.id}\``, inline: true },
          { name: 'Account created', value: when(user.createdAt), inline: true },
          { name: 'Bot roles', value: (await rolesOf(user)).join(', ') || 'none', inline: true },
          { name: 'Instance staff', value: staff ? 'yes' : 'no', inline: true },
        );

      const guild = await ctx.guild();
      const member = guild ? await guild.members.resolve(user.id).catch(() => null) : null;
      if (guild && !member) {
        embed.addFields({ name: 'This server', value: 'Not a member' });
      } else if (guild && member) {
        const perms = permissionsIn(member, guild, ctx.channelId);
        const roles = member.roles.roleIds.map((id) => guild.roles.get(id)?.name).filter((name) => name && name !== '@everyone');
        const held: PermissionString[] = perms.has('Administrator') ? ['Administrator'] : NOTABLE.filter((p) => perms.has(p));

        embed.addFields(
          { name: 'Nickname', value: member.nick ?? '—', inline: true },
          { name: 'Joined server', value: when(member.joinedAt), inline: true },
          { name: 'Server owner', value: guild.ownerId === user.id ? 'yes' : 'no', inline: true },
          { name: `Roles (${roles.length})`, value: roles.join(', ') || '—' },
          { name: 'Notable permissions here', value: held.map(permissionLabel).join(', ') || 'none' },
        );
      }

      return ctx.reply({ embeds: [embed] });
    },
  });

  return { commands: [whoami] };
};

export default plugin;
