import type { Migration } from 'kysely/migration';
import * as init from './0001_init.js';
import * as plugins from './0002_plugins.js';
import * as pluginOps from './0003_plugin_ops.js';
import * as pluginIds from './0004_plugin_ids.js';

/** Every migration, in order. Names sort in the order they must run; never rename or edit a shipped one. */
export const migrations: Record<string, Migration> = {
  '0001_init': init,
  '0002_plugins': plugins,
  '0003_plugin_ops': pluginOps,
  '0004_plugin_ids': pluginIds,
};
