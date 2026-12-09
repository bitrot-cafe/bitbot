// !invite: DM a link that adds the bot to a server. Built in, not enabled by default.
import type { PluginFactory } from 'bitbot';

const plugin: PluginFactory = (bot) => ({
  commands: [
    {
      name: 'invite',
      description: 'Link to add the bot to a server (includes the permissions its plugins need).',
      run: async (ctx) => {
        try {
          await ctx.dm(`Add me to a server: ${bot.inviteUrl(ctx.client)}`);
        } catch {
          // DMs closed (privacy settings) or blocked: say so instead of failing silently.
          return ctx.reply("I couldn't DM you. Check your privacy settings, or ask an admin for the link.");
        }
        if (!ctx.isDM) await ctx.react('📬').catch(() => {}); // "check your DMs"; skip if reactions are blocked
      },
    },
  ],
});

export default plugin;
