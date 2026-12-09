// !readtext: upload a .txt file with the command, and the bot posts what's in it. An example of
// ctx.attachments: check what was attached, cap what you download, and fit the reply in one message.
import type { CommandContext, PluginFactory } from 'bitbot';

const MAX_BYTES = 64 * 1024; // don't download anything bigger
const MESSAGE_MAX = 2000; // Fluxer's message length limit

/** The first attachment that looks like plain text. */
const textFile = (ctx: CommandContext) =>
  ctx.attachments.find((a) => a.filename.toLowerCase().endsWith('.txt') || a.contentType?.startsWith('text/plain'));

/** Cut `text` to fit in a code block in one message, at a line break where possible, and say so. */
function fit(text: string, name: string) {
  const header = `**${name}**\n`;
  const room = MESSAGE_MAX - header.length - '```\n\n```'.length - '\n…(cut)'.length;
  if (text.length <= room) return `${header}\`\`\`\n${text}\n\`\`\``;
  let cut = text.slice(0, room);
  const lastBreak = cut.lastIndexOf('\n');
  if (lastBreak > room / 2) cut = cut.slice(0, lastBreak);
  return `${header}\`\`\`\n${cut}\n\`\`\`\n…(cut)`;
}

const plugin: PluginFactory = () => ({
  commands: [
    {
      name: 'readtext',
      description: 'Attach a .txt file to the command; the bot posts what it says.',
      usage: '(with a .txt file attached)',
      run: async (ctx) => {
        const file = textFile(ctx);
        if (!file?.url) return ctx.usage('Attach a .txt file to the message.');
        if (file.size > MAX_BYTES) return ctx.reply(`That file is too big (${Math.ceil(file.size / 1024)} KiB; the limit is 64 KiB).`);
        await ctx.typing().catch(() => {});
        const res = await fetch(file.url, { signal: ctx.signal });
        if (!res.ok) return ctx.reply(`Couldn't download it (HTTP ${res.status}).`);
        // Decoded as UTF-8; invalid bytes become U+FFFD. Backticks are swapped so the code block can't be closed early.
        const text = (await res.text()).replaceAll('```', 'ˋˋˋ').trim();
        if (!text) return ctx.reply(`**${file.filename}** is empty.`);
        return ctx.reply(fit(text, file.filename.replaceAll('*', '\\*')));
      },
    },
  ],
});

export default plugin;
