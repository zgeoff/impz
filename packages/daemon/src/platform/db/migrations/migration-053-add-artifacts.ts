import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// `origin_imp_id` has no foreign key: an artifact outlives the imp it came from. A row that a tag
// or a holder names cannot be deleted. The image and checkpoint tables stay as they are.
export const MIGRATION_053_ADD_ARTIFACTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .createTable('artifacts')
      .addColumn('id', 'text', (column) => column.primaryKey())
      .addColumn('kind', 'text', (column) =>
        column
          .notNull()
          .check(sql`kind IN ('image', 'template', 'checkpoint', 'sleep', 'boot-template')`),
      )
      .addColumn('origin_imp_id', 'text')
      .addColumn('parent_id', 'text', (column) => column.references('artifacts.id'))
      .addColumn('storage_key', 'text', (column) => column.notNull().unique())
      .addColumn('digest', 'text')
      .addColumn('seal_error', 'text')
      .addColumn('source_digest', 'text')
      .addColumn('state', 'text', (column) =>
        column.notNull().check(sql`state IN ('ready', 'removing')`),
      )
      .addColumn('parts', 'text', (column) => column.notNull())
      .addColumn('meta', 'text')
      .addColumn('size_bytes', 'integer', (column) => column.notNull())
      .addColumn('created_at', 'integer', (column) => column.notNull())
      .addColumn('last_used_at', 'integer', (column) => column.notNull())
      .execute();

    await db.schema
      .createIndex('artifacts_origin_imp_id')
      .on('artifacts')
      .column('origin_imp_id')
      .execute();

    await db.schema
      .createIndex('artifacts_parent_id')
      .on('artifacts')
      .column('parent_id')
      .execute();

    await db.schema
      .createTable('artifact_tags')
      .addColumn('scope', 'text', (column) => column.notNull())
      .addColumn('name', 'text', (column) => column.notNull())
      .addColumn('artifact_id', 'text', (column) => column.notNull().references('artifacts.id'))
      .addPrimaryKeyConstraint('artifact_tags_pk', ['scope', 'name'])
      .execute();

    await db.schema
      .createIndex('artifact_tags_artifact_id')
      .on('artifact_tags')
      .column('artifact_id')
      .execute();

    await db.schema
      .createTable('artifact_holders')
      .addColumn('artifact_id', 'text', (column) => column.notNull().references('artifacts.id'))
      .addColumn('holder', 'text', (column) => column.notNull())
      .addPrimaryKeyConstraint('artifact_holders_pk', ['artifact_id', 'holder'])
      .execute();

    await db.schema
      .createIndex('artifact_holders_holder')
      .on('artifact_holders')
      .column('holder')
      .execute();
  },
};
