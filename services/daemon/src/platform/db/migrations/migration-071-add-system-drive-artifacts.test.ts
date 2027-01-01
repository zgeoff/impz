import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it keeps each artifact, its part digests and its tag from migration 070, and lets a system drive in', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '070_add_ticket_reissued_from');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at,
       last_used_at, part_digests)
     VALUES ('img-1', 'image', 'img-1', 'ready', '["disk"]', 1, 1, 1, '{"disk":{"digest":"d","sizeBytes":1}}')`,
  );

  await runSql(
    db,
    `INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'base', 'img-1')`,
  );

  await runMigrationsTo(db, '071_add_system_drive_artifacts');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
     VALUES ('sd-1', 'system-drive', 'sd-1', 'ready', '["disk"]', 1, 1, 1)`,
  );

  const artifacts = await runSql(db, 'SELECT id, kind, part_digests FROM artifacts ORDER BY id');
  const tags = await runSql(db, 'SELECT scope, name, artifact_id FROM artifact_tags');

  expect({ artifacts, tags }).toStrictEqual({
    artifacts: [
      { id: 'img-1', kind: 'image', part_digests: '{"disk":{"digest":"d","sizeBytes":1}}' },
      { id: 'sd-1', kind: 'system-drive', part_digests: null },
    ],
    tags: [{ scope: 'images', name: 'base', artifact_id: 'img-1' }],
  });
});

test('it still refuses an artifact of a kind that it does not know', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const insert = runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
     VALUES ('x-1', 'unknown', 'x-1', 'ready', '["disk"]', 1, 1, 1)`,
  );

  await expect(insert).rejects.toThrow();
});
