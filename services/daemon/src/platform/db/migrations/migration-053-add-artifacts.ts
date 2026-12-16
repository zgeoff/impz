import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// `origin_imp_id` has no foreign key: an artifact outlives the imp it came from.
export const MIGRATION_053_ADD_ARTIFACTS: Migration = {
  async up(db: Kysely<NoTables>) {
    await db.schema
      .createTable('artifacts')
      .addColumn('id', 'text', (column) => column.primaryKey().notNull())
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
      .addColumn('parts', 'text', (column) =>
        column.notNull().check(sql`json_valid(parts) AND json_type(parts) = 'array'`),
      )
      .addColumn('meta', 'text', (column) => column.check(sql`meta IS NULL OR json_valid(meta)`))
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
      .addColumn('scope', 'text', (column) =>
        column.notNull().check(sql`scope IN ('images', 'boot') OR scope GLOB 'imp:?*'`),
      )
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
      .addColumn('holder', 'text', (column) =>
        column
          .notNull()
          .check(
            sql`holder GLOB 'imp:?*' OR holder GLOB 'artifact:?*' OR holder GLOB 'pin:?*' OR holder GLOB 'operation:?*'`,
          ),
      )
      .addPrimaryKeyConstraint('artifact_holders_pk', ['artifact_id', 'holder'])
      .execute();

    await db.schema
      .createIndex('artifact_holders_holder')
      .on('artifact_holders')
      .column('holder')
      .execute();
  },
};
