import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it gives an artifact of the older schema no failures, no retry time and no deferral', async () => {
  const old = createUnmigratedDatabase();

  await runMigrationsTo(old, '053_add_artifacts');

  await sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
    VALUES ('img-old', 'image', 'img-old', 'ready', '["disk"]', 1, 1, 1)
  `.execute(old);

  await runMigrations(old);

  const rows = await sql`
    SELECT seal_failures, seal_retry_at, seal_deferred FROM artifacts
  `.execute(old);

  expect(rows.rows).toStrictEqual([{ seal_failures: 0, seal_retry_at: null, seal_deferred: 0 }]);
});

test('it refuses a deferral flag other than 0 and 1', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const inserted = sql`
    INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at, seal_deferred)
    VALUES ('img-1', 'image', 'img-1', 'ready', '["disk"]', 1, 1, 1, 2)
  `.execute(db);

  await expect(inserted).rejects.toThrow();
});
