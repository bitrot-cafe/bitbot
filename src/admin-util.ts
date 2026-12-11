import { audit } from './audit.js';

/* Helpers shared by the !root and !admin command groups. */

/** "name (id)", for log lines. */
export const who = (ctx: { user: { username: string; id: string } }) => `${ctx.user.username} (${ctx.user.id})`;

/** Record an action in the audit log, under the command group ("root" or "admin"). */
export const recorder =
  (source: string) =>
  (ctx: { user: { id: string; username: string } }, action: string, target: string, details?: Record<string, unknown>) =>
    audit(source, { action, actor: ctx.user, target, details });

const SOURCE: Record<string, string> = {
  env: 'env',
  file: 'config file',
  guild: 'this guild',
  db: 'set here',
  default: 'default',
  missing: 'not set',
};
/** A setting's source, for display; "missing" is reserved for required settings without a value. */
export const sourceLabel = (s: { source: string; missing: boolean }) => (s.missing ? '**missing**' : SOURCE[s.source]);
