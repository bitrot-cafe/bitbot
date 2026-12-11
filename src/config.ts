import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOn } from './checks.js';

/*
 * Bootstrap settings: what the bot needs before its database is open, plus anything that must never be
 * changed from chat. Read once from the environment; configure them in ../.env (see .env.example).
 * Everything else is a setting in the database (src/settings.ts), editable with !admin config.
 */

/**
 * Read an environment variable. NAME_FILE takes precedence and holds a path to a file with the value
 * (trimmed), which is how Docker/compose secrets are passed. Empty means unset.
 */
export function readEnv(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim() || undefined;
    } catch (error) {
      throw new Error(`${name}_FILE points at ${file}, which can't be read: ${(error as Error).message}`);
    }
  }
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Every environment variable the bot reads by a fixed name: bootstrap and build. A core setting's derived
 * name (BITBOT_<KEY>, settings.ts) must not be one of these, nor one of these minus `_FILE`: readEnv would
 * read BITBOT_PERMISSIONS_FILE as "the file holding BITBOT_PERMISSIONS".
 */
export const FIXED_ENV = [
  'BITBOT_TOKEN',
  'BITBOT_INSTANCE',
  'BITBOT_DATABASE_URL',
  'BITBOT_PLUGINS_DIR',
  'BITBOT_PERMISSIONS_FILE',
  'BITBOT_PREFIX',
  'BITBOT_SAFE_MODE',
  'BITBOT_AUTO_INSTALL_LOCAL_DEPS',
  'BITBOT_CONFIG_DIR',
  'BITBOT_COMMIT',
  'BITBOT_VERSION',
  'BITBOT_WATCH',
];

/** The app folder (where package.json lives), for resolving relative paths. */
export const appRoot = fileURLToPath(new URL('../', import.meta.url));

/** Bot token. Required. Secret: prefer BITBOT_TOKEN_FILE. */
export const token = readEnv('BITBOT_TOKEN') ?? '';

/** Self-hosted instance (bare hostname or URL); empty means fluxer.app. */
export const instance = readEnv('BITBOT_INSTANCE') ?? '';

/**
 * Folder of plugins, loaded at runtime. Default: plugins/ in the app folder. Always absolute: git runs in
 * other folders, so a relative path would point somewhere else for it.
 */
export const pluginsDir = resolve(readEnv('BITBOT_PLUGINS_DIR') ?? join(appRoot, 'plugins'));

/**
 * Plugin config files (config/<id>.yaml): settings that can't be set or seen from chat, and pins. Default:
 * config/ in the app folder. The bot creates files there and never edits them.
 */
export const configDir = resolve(readEnv('BITBOT_CONFIG_DIR') ?? join(appRoot, 'config'));

/**
 * Database: `sqlite:<path>` (relative to the app folder; `sqlite::memory:` for tests) or a
 * `postgres://user:pass@host:5432/db` URL. Holds a password for Postgres, so prefer BITBOT_DATABASE_URL_FILE.
 */
export const databaseUrl = readEnv('BITBOT_DATABASE_URL') ?? 'sqlite:data/bitbot.db';

/**
 * Safe mode: start with no plugins at all (builtins included), so one that breaks the bot can be disabled
 * from chat (`!root plugins disable <plugin>`). Plugin repos are still kept in shape; nothing of a plugin's
 * runs. On with BITBOT_SAFE_MODE=true, or for one boot after repeated crashes nobody could be blamed for
 * (crashes.ts). `safeModeReason` says which.
 */
export let safeMode = isOn(readEnv('BITBOT_SAFE_MODE'));
export let safeModeReason = safeMode ? 'BITBOT_SAFE_MODE=true' : '';

/** Turn safe mode on for this run (before plugins load). */
export function enterSafeMode(reason: string) {
  safeMode = true;
  safeModeReason = reason;
}
