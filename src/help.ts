import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { appRoot } from './config.js';
import { coreSettings } from './core-settings.js';
import { createLogger } from './logger.js';
import { optionsUsage } from './options.js';
import { permissionLabel } from './permissions.js';
import { type BotCommand, commands, leaves, modules, plugins, requiredRolesOf } from './registry.js';

/* Shared by the !help command and the generated web help page. */

const log = createLogger('help');

/** `id`: a module's id or a plugin's path; `key`: what `!help <key>` takes (a plugin's bitbot.id). */
export type Section = { title: string; id: string; key: string; description?: string; commands: BotCommand[] };

/**
 * Built-in modules first, then each plugin, as runnable commands (subcommands flattened, e.g. "admin status").
 * A plugin's commands mounted under !root / !admin are listed with the plugin (as "admin access sync"),
 * not with the core group. Commands that lost a name clash are left out (they can't be run).
 */
export function sections(): Section[] {
  const runnable = [...commands.values()].flatMap(leaves);
  return [
    ...modules.map((m) => ({
      title: m.title,
      id: m.id,
      key: m.id,
      description: m.description,
      commands: m.commands
        .filter((c) => commands.get(c.name) === c)
        .flatMap(leaves)
        .filter((c) => !c.origin),
    })),
    ...plugins.map((p) => ({
      title: p.meta.title,
      id: p.path,
      key: p.meta.id,
      description: p.meta.description,
      commands: runnable.filter((c) => c.origin === p.path),
    })),
  ].filter((s) => s.commands.length);
}

/** Usage lines for a group's subcommands, shown when the group itself is run. */
export const groupUsage = (group: BotCommand, prefix: string) =>
  leaves(group)
    .map((c) => `\`${usageLine(c, prefix)}\` — ${c.description}`)
    .join('\n');

/** "!name <usage>". Pass the prefix of the guild it's shown in; default: the bot-wide prefix. */
export const usageLine = (c: BotCommand, prefix = coreSettings.prefix()) => {
  const usage = c.usage ?? (c.options?.length ? optionsUsage(c.options) : '');
  return `${prefix}${c.name}${usage ? ` ${usage}` : ''}`;
};

/** The other ways to type a (resolved) command: a subcommand's alias replaces only its own word ("!admin acc"). */
export function aliasesOf(c: BotCommand, prefix = coreSettings.prefix()) {
  const parent = c.name.split(' ').slice(0, -1);
  return (c.aliases ?? []).map((a) => `${prefix}${[...parent, a].join(' ')}`);
}

export function whoCanUse(c: BotCommand) {
  const roles = requiredRolesOf(c);
  if (roles.includes('root')) return 'Bot root';
  const parts = [...roles.map((r) => (r === 'admin' ? 'Bot admins' : `Bot role: ${r}`)), ...(c.userPermissions ?? []).map(permissionLabel)];
  return parts.join(', ') || 'Everyone';
}

const aliasCell = (c: BotCommand) => {
  const also = aliasesOf(c);
  return also.length ? `<br><small>also ${also.map((a) => `<code>${escapeHtml(a)}</code>`).join(', ')}</small>` : '';
};

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/**
 * Write a static help page listing every command, if one is configured (setting core.help_page_path, or
 * BITBOT_HELP_PAGE_PATH). Call after plugins load.
 * Returns the path written, or null if not configured or the write failed.
 */
export async function writeHelpPage(botName: string): Promise<string | null> {
  const configured = coreSettings.helpPagePath();
  if (!configured) return null;
  // Relative to the app folder, like every other configured path (database, permissions.yaml).
  const helpPagePath = isAbsolute(configured) ? configured : join(appRoot, configured);
  const prefix = coreSettings.prefix();
  const body = sections()
    .map(
      (s) => `<section>
  <h2>${escapeHtml(s.title)}</h2>${s.description ? `\n  <p>${escapeHtml(s.description)}</p>` : ''}
  <table>
    <thead><tr><th>Command</th><th>Description</th><th>Who can use it</th></tr></thead>
    <tbody>
${s.commands.map((c) => `      <tr><td><code>${escapeHtml(usageLine(c))}</code>${aliasCell(c)}</td><td>${escapeHtml(c.description)}</td><td>${escapeHtml(whoCanUse(c))}</td></tr>`).join('\n')}
    </tbody>
  </table>
</section>`,
    )
    .join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(botName)} commands</title>
<style>
  :root { color-scheme: light dark; --bg: #fff; --fg: #1a1a1a; --muted: #666; --line: #ddd; --code: #f2f2f2; }
  @media (prefers-color-scheme: dark) { :root { --bg: #18191c; --fg: #e6e6e6; --muted: #9a9a9a; --line: #333; --code: #26272b; } }
  body { background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; max-width: 960px; margin: 0 auto; padding: 24px 16px; }
  h1 { margin: 0 0 4px; } h2 { margin: 32px 0 4px; } p { color: var(--muted); margin: 0 0 12px; }
  /* Fixed layout + set widths so every section's columns line up, whatever their content. */
  table { width: 100%; border-collapse: collapse; table-layout: fixed; } th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th:nth-child(1) { width: 34%; } th:nth-child(2) { width: 46%; } th:nth-child(3) { width: 20%; }
  th { color: var(--muted); font-weight: 600; font-size: 13px; } code { background: var(--code); padding: 2px 6px; border-radius: 4px; overflow-wrap: anywhere; }
  footer { margin-top: 40px; color: var(--muted); font-size: 13px; }
  @media (max-width: 640px) { th:nth-child(3), td:nth-child(3) { display: none; } th:nth-child(1) { width: 45%; } th:nth-child(2) { width: 55%; } }
</style>
</head>
<body>
<h1>${escapeHtml(botName)} commands</h1>
<p>Prefix: <code>${escapeHtml(prefix)}</code> · <code>${escapeHtml(prefix)}help &lt;plugin | command&gt;</code> in chat for details.</p>
${body}
<footer>Generated <time datetime="${new Date().toISOString()}">${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC</time> from the plugins this bot has loaded.</footer>
</body>
</html>
`;
  try {
    await mkdir(dirname(helpPagePath), { recursive: true });
    await writeFile(helpPagePath, html);
    log.info(`Wrote help page to ${helpPagePath}`);
    return helpPagePath;
  } catch (error) {
    log.error('Could not write the help page', error);
    return null;
  }
}
