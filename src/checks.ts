/* Small input checks shared by what reads the environment, chat input, package.json and lockfiles. */

/** A plain JSON object (not null, not an array). */
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A Fluxer ID (a snowflake): digits only. */
export const isId = (text: string) => /^\d{1,25}$/.test(text);

/** A plugin id or a bot role name: lower case letters, digits and "-", at most 64 characters. */
export const isName = (text: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(text);

/** "true", "on", "yes" or "1" (any case): how every on/off value is written (env, chat). */
export const isOn = (text: string | undefined) => /^(true|on|yes|1)$/i.test(text?.trim() ?? '');

/** "false", "off", "no" or "0" (any case). */
export const isOff = (text: string | undefined) => /^(false|off|no|0)$/i.test(text?.trim() ?? '');
