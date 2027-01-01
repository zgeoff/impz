import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it adds part digests that an existing artifact leaves empty', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '064_add_set_holders_and_move_disks');

  await sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES ('img-old', 'image', 'img-old', 'ready', '["disk"]', 1, 1, 1)
  `.execute(db);

  await runMigrations(db);

  const rows = await sql`SELECT id, part_digests FROM artifacts`.execute(db);

  expect(rows.rows).toStrictEqual([{ id: 'img-old', part_digests: null }]);
});

test('it adds a table of set indexes keyed by the set name', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '065_add_set_indexes_and_part_digests');

  await sql`
    INSERT INTO set_indexes (name, index_json, digest, holder, created_at)
    VALUES ('move/t1', '{}', 'sha256:aa', 'set:move/t1', 1)
  `.execute(db);

  const second = sql`
    INSERT INTO set_indexes (name, index_json, digest, holder, created_at)
    VALUES ('move/t1', '{}', 'sha256:bb', 'set:move/t1', 2)
  `.execute(db);

  await expect(second).rejects.toThrow();
});
