import type { Kysely } from 'kysely';

// Custom plugin ids (0.6.7): the id root gave a plugin, by its path, instead of the one it declares. Its own
// table (not the allowlist row), so it survives a disable/enable and a repo re-add, as protection does.
// Unique: two plugins can't hold one id.
export async function up(db: Kysely<unknown>) {
  await db.schema
    .createTable('plugin_ids')
    .addColumn('path', 'text', (c) => c.primaryKey())
    .addColumn('id', 'text', (c) => c.notNull().unique())
    .addColumn('set_at', 'text', (c) => c.notNull())
    .addColumn('set_by', 'text')
    .execute();
}
