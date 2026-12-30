import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { NoTables } from './no-tables';

const SchemaObject = z.object({ name: z.string(), sql: z.string() });

export const MIGRATION_088_ADD_BACKUP_AND_WATCHDOG_FILES: Migration = {
  async up(db: Kysely<NoTables>) {
    await requireRebuildDependencies(db);

    const source = await sql`
      SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name = 'artifacts'
    `.execute(db);

    const original = SchemaObject.parse(source.rows[0]).sql;
    const heading = /^CREATE TABLE "?artifacts"?\s*\(/iu;
    const references = /\bREFERENCES\s+"?artifacts"?\s*\(/giu;
    const kindCheck = /(?<kinds>check\s*\(kind\s+IN\s*\([^)]*'checkpoint-history')\s*\)/iu;

    invariant(
      heading.test(original) && kindCheck.test(original),
      'Unknown artifacts table schema.',
    );

    const rebuilt = original
      .replace(heading, 'CREATE TABLE artifacts_rebuilt (')
      .replaceAll(references, 'REFERENCES artifacts_rebuilt (')
      .replace(kindCheck, "$<kinds>, 'watchdog', 'backup')");

    const attached = await sql`
      SELECT name, sql FROM sqlite_schema
      WHERE tbl_name = 'artifacts' AND type IN ('index', 'trigger') AND sql IS NOT NULL
      ORDER BY type, name
    `.execute(db);

    const dependentTriggers = await sql`
      SELECT name, sql FROM sqlite_schema
      WHERE tbl_name IN ('file_holds', 'image_file_metadata') AND type = 'trigger'
      ORDER BY name
    `.execute(db);

    // Deferred foreign keys alone leave a failed commit after the referenced table is dropped.
    // Save the dependent rows before rebuilding artifacts within the runner's transaction.
    await sql`CREATE TEMP TABLE previous_file_holds AS SELECT * FROM file_holds`.execute(db);

    await sql`CREATE TEMP TABLE previous_image_file_metadata AS SELECT * FROM image_file_metadata`.execute(
      db,
    );

    const triggers = z.array(SchemaObject).parse(dependentTriggers.rows);

    for (const trigger of triggers) {
      await sql`DROP TRIGGER ${sql.id(trigger.name)}`.execute(db);
    }

    await sql`DELETE FROM file_holds`.execute(db);
    await sql`DELETE FROM image_file_metadata`.execute(db);
    await sql.raw(rebuilt).execute(db);
    await sql`INSERT INTO artifacts_rebuilt SELECT * FROM artifacts`.execute(db);
    await sql`DROP TABLE artifacts`.execute(db);

    await renameRebuiltArtifacts(db);

    await sql`INSERT INTO file_holds SELECT * FROM previous_file_holds`.execute(db);
    await sql`DROP TABLE previous_file_holds`.execute(db);

    await sql`INSERT INTO image_file_metadata SELECT * FROM previous_image_file_metadata`.execute(
      db,
    );

    await sql`DROP TABLE previous_image_file_metadata`.execute(db);

    for (const saved of [...z.array(SchemaObject).parse(attached.rows), ...triggers]) {
      await sql.raw(saved.sql).execute(db);
    }

    await createBackupStateTables(db);

    const violations = await sql`PRAGMA foreign_key_check`.execute(db);

    invariant(violations.rows.length === 0, 'The artifacts migration left foreign key violations.');
  },
};

async function requireRebuildDependencies(db: Kysely<NoTables>): Promise<void> {
  const enforcement = await sql`PRAGMA foreign_keys`.execute(db);

  const state = z.object({ foreign_keys: z.literal(1) }).safeParse(enforcement.rows[0]);

  invariant(state.success, 'The artifacts rebuild requires foreign keys.');

  // A previously unknown ON DELETE action could discard data and still pass foreign_key_check.
  const unsupported = await sql`
    SELECT source.name AS child, fk."table" AS parent, fk."from" AS column_name
    FROM sqlite_schema AS source JOIN pragma_foreign_key_list(source.name) AS fk
    WHERE source.type = 'table'
      AND lower(fk."table") IN ('artifacts', 'file_holds', 'image_file_metadata')
      AND NOT (
        lower(fk."table") = 'artifacts' AND coalesce(fk."to", '') = 'id'
        AND ((source.name = 'artifacts' AND fk."from" = 'parent_id')
          OR (source.name = 'file_holds' AND fk."from" = 'artifact_id')
          OR (source.name = 'image_file_metadata' AND fk."from" = 'files_id'))
      )
  `.execute(db);

  invariant(
    unsupported.rows.length === 0,
    `Unexpected artifacts rebuild dependencies: ${JSON.stringify(unsupported.rows)}.`,
  );
}

async function renameRebuiltArtifacts(db: Kysely<NoTables>): Promise<void> {
  const pragma = await sql`PRAGMA legacy_alter_table`.execute(db);

  const previous = z
    .object({ legacy_alter_table: z.union([z.literal(0), z.literal(1)]) })
    .parse(pragma.rows[0]);

  // Views refer to artifacts while the table is absent. The legacy rename keeps their SQL intact.
  await sql`PRAGMA legacy_alter_table = ON`.execute(db);

  try {
    await sql`ALTER TABLE artifacts_rebuilt RENAME TO artifacts`.execute(db);
  } finally {
    await sql`PRAGMA legacy_alter_table = ${sql.lit(previous.legacy_alter_table)}`.execute(db);
  }
}

async function createBackupStateTables(db: Kysely<NoTables>): Promise<void> {
  // SQLite's sequence survives the deletion of an imp and its revision row.
  await sql`
    CREATE TABLE backup_disk_revisions (
      imp_id TEXT NOT NULL UNIQUE REFERENCES imps(id) ON DELETE CASCADE,
      revision INTEGER PRIMARY KEY AUTOINCREMENT
    )
  `.execute(db);

  await sql`INSERT INTO backup_disk_revisions (imp_id) SELECT id FROM imps`.execute(db);

  await sql`
    CREATE TRIGGER backup_imp_added AFTER INSERT ON imps
    BEGIN
      INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id);
    END
  `.execute(db);

  await sql`
    CREATE TRIGGER backup_disk_changed AFTER UPDATE OF disk_changed_at_ms ON imps
    BEGIN
      INSERT INTO backup_disk_revisions (imp_id) VALUES (NEW.id)
      ON CONFLICT (imp_id) DO UPDATE SET revision = excluded.revision;
    END
  `.execute(db);

  await sql`
    CREATE TABLE backup_last_success (
      id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
      snapshot_id TEXT NOT NULL,
      finished_at_ms INTEGER NOT NULL
    )
  `.execute(db);
}
