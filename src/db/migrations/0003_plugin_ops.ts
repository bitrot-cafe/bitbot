import type { Kysely } from 'kysely';

// Plugin operations (0.6.3): "stopped" on the allowlist row (so disable clears it), and protection in its own
// table keyed by the plugin's id (so it survives a disable/enable and a repo re-add). Portable schema only;
// one column per ALTER TABLE (SQLite).
export async function up(db: Kysely<unknown>) {
  await db.schema.alterTable('plugins_enabled').addColumn('stopped_at', 'text').execute();
  await db.schema.alterTable('plugins_enabled').addColumn('stopped_by', 'text').execute();

  await db.schema
    .createTable('plugins_protected')
    .addColumn('id', 'text', (c) => c.primaryKey())
    .addColumn('protected_at', 'text', (c) => c.notNull())
    .addColumn('protected_by', 'text')
    .execute();
}
