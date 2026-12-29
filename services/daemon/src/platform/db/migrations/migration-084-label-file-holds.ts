import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import * as z from 'zod';
import type { NoTables } from './no-tables';

export const MIGRATION_084_LABEL_FILE_HOLDS: Migration = {
  async up(db: Kysely<NoTables>) {
    await requireMappableHolds(db);

    await sql`
      CREATE TABLE file_holds (
        artifact_id TEXT NOT NULL REFERENCES artifacts(id),
        holder TEXT NOT NULL CHECK (typeof(holder) = 'text' AND length(holder) > 0),
        label TEXT CHECK (label IS NULL OR typeof(label) = 'text'),
        alias_of TEXT,
        ref TEXT,
        created_at INTEGER,
        CHECK (label IS NOT NULL OR (alias_of IS NULL AND ref IS NULL AND created_at IS NULL))
      )
    `.execute(db);

    await sql`
      CREATE UNIQUE INDEX file_holds_label ON file_holds (holder, label)
      WHERE label IS NOT NULL
    `.execute(db);

    await sql`
      CREATE UNIQUE INDEX file_holds_unlabelled ON file_holds (holder, artifact_id)
      WHERE label IS NULL
    `.execute(db);

    await sql`CREATE INDEX file_holds_artifact_id ON file_holds (artifact_id)`.execute(db);

    await sql`
      INSERT INTO file_holds (artifact_id, holder, label, alias_of, ref, created_at)
      SELECT artifact_id, scope, name, alias_of, ref, created_at FROM artifact_tags
      UNION ALL
      SELECT artifact_id, holder, NULL, NULL, NULL, NULL FROM artifact_holders
    `.execute(db);

    await sql`DROP TABLE artifact_tags`.execute(db);
    await sql`DROP TABLE artifact_holders`.execute(db);

    await createTagView(db);
    await createHolderView(db);
  },
};

async function requireMappableHolds(db: Kysely<NoTables>): Promise<void> {
  const invalid = await sql`
    SELECT CAST(tag.artifact_id AS TEXT) AS id, 'tag' AS kind,
      CAST(tag.scope AS TEXT) || '/' || CAST(tag.name AS TEXT) AS name
    FROM artifact_tags tag LEFT JOIN artifacts ON artifacts.id = tag.artifact_id
    WHERE artifacts.id IS NULL OR typeof(tag.scope) <> 'text' OR typeof(tag.name) <> 'text'
      OR NOT (tag.scope IN ('images', 'boot') OR tag.scope GLOB 'imp:?*')
    UNION ALL
    SELECT CAST(held.artifact_id AS TEXT), 'holder', CAST(held.holder AS TEXT)
    FROM artifact_holders held LEFT JOIN artifacts ON artifacts.id = held.artifact_id
    WHERE artifacts.id IS NULL OR typeof(held.holder) <> 'text' OR length(held.holder) = 0
    ORDER BY id, kind, name
    LIMIT 1
  `.execute(db);

  const [row] = invalid.rows;

  if (row !== undefined) {
    const invalidHold = z.object({ id: z.string(), kind: z.string(), name: z.string() }).parse(row);

    throw new Error(
      `artifact ${invalidHold.id} has an unmappable ${invalidHold.kind} ${invalidHold.name}`,
    );
  }
}

// SQLite views keep legacy reads and writes on the same rows as the new hold API.
async function createTagView(db: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE VIEW artifact_tags AS
    SELECT holder AS scope, label AS name, artifact_id, alias_of, ref, created_at
    FROM file_holds
    WHERE label IS NOT NULL AND (holder IN ('images', 'boot') OR holder GLOB 'imp:?*')
  `.execute(db);

  await sql`
    CREATE TRIGGER artifact_tags_insert INSTEAD OF INSERT ON artifact_tags BEGIN
      SELECT RAISE(ABORT, 'invalid artifact tag')
      WHERE NEW.name IS NULL
        OR NOT COALESCE(NEW.scope IN ('images', 'boot') OR NEW.scope GLOB 'imp:?*', 0);
      INSERT INTO file_holds (artifact_id, holder, label, alias_of, ref, created_at)
      VALUES (NEW.artifact_id, NEW.scope, NEW.name, NEW.alias_of, NEW.ref, NEW.created_at);
    END
  `.execute(db);

  await sql`
    CREATE TRIGGER artifact_tags_update INSTEAD OF UPDATE ON artifact_tags BEGIN
      SELECT RAISE(ABORT, 'invalid artifact tag')
      WHERE NEW.name IS NULL
        OR NOT COALESCE(NEW.scope IN ('images', 'boot') OR NEW.scope GLOB 'imp:?*', 0);
      UPDATE file_holds SET artifact_id = NEW.artifact_id, holder = NEW.scope,
        label = NEW.name, alias_of = NEW.alias_of, ref = NEW.ref, created_at = NEW.created_at
      WHERE holder = OLD.scope AND label = OLD.name;
    END
  `.execute(db);

  await sql`
    CREATE TRIGGER artifact_tags_delete INSTEAD OF DELETE ON artifact_tags BEGIN
      DELETE FROM file_holds WHERE holder = OLD.scope AND label = OLD.name;
    END
  `.execute(db);
}

async function createHolderView(db: Kysely<NoTables>): Promise<void> {
  await sql`
    CREATE VIEW artifact_holders AS
    SELECT artifact_id, holder FROM file_holds WHERE label IS NULL
  `.execute(db);

  await sql`
    CREATE TRIGGER artifact_holders_insert INSTEAD OF INSERT ON artifact_holders BEGIN
      SELECT RAISE(ABORT, 'invalid artifact holder')
      WHERE NOT COALESCE(
        (NEW.holder GLOB 'imp:?*' OR NEW.holder GLOB 'artifact:?*' OR NEW.holder GLOB 'pin:?*'
          OR NEW.holder GLOB 'operation:?*' OR NEW.holder GLOB 'set:?*')
        AND instr(CAST(NEW.holder AS BLOB), x'00') = 0
        AND NEW.holder NOT GLOB
          '*[' || char(1) || '-' || char(31) || char(127) || '-' || char(159) || ']*',
        0
      );
      INSERT INTO file_holds (artifact_id, holder) VALUES (NEW.artifact_id, NEW.holder);
    END
  `.execute(db);

  await sql`
    CREATE TRIGGER artifact_holders_delete INSTEAD OF DELETE ON artifact_holders BEGIN
      DELETE FROM file_holds
      WHERE artifact_id = OLD.artifact_id AND holder = OLD.holder AND label IS NULL;
    END
  `.execute(db);
}
