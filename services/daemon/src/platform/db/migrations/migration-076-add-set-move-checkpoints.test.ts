import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it reads a ticket from migration 075 as one that carries no checkpoint', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '075_add_grant_scope');

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by)
     VALUES ('t1', 'aa', 'web', 1, 1, 2)`,
  );

  await runMigrationsTo(db, '076_add_set_move_checkpoints');

  const tickets = await runSql(
    db,
    'SELECT id, checkpoints, checkpoint_bytes, max_checkpoint_disk_bytes FROM move_tickets',
  );

  expect(tickets).toStrictEqual([
    { id: 't1', checkpoints: 0, checkpoint_bytes: 0, max_checkpoint_disk_bytes: 0 },
  ]);
});

test('it keeps each artifact and its tag from migration 075, and lets a checkpoint history in', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '075_add_grant_scope');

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

  await runMigrations(db);

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
     VALUES ('ch-1', 'checkpoint-history', 'ch-1', 'ready', '["delta-0"]', 1, 1, 1)`,
  );

  const artifacts = await runSql(db, 'SELECT id, kind, part_digests FROM artifacts ORDER BY id');
  const holds = await runSql(db, 'SELECT holder, label, artifact_id FROM file_holds');

  expect({ artifacts, holds }).toStrictEqual({
    artifacts: [
      { id: 'ch-1', kind: 'checkpoint-history', part_digests: null },
      { id: 'img-1', kind: 'image', part_digests: '{"disk":{"digest":"d","sizeBytes":1}}' },
    ],
    holds: [{ holder: 'images', label: 'base', artifact_id: 'img-1' }],
  });
});

test('it runs again after a run that failed to rebuild the artifacts left nothing of itself', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '075_add_grant_scope');
  await runSql(db, 'CREATE TABLE artifacts_rebuilt (id text)');

  const failed = runMigrations(db);

  await expect(failed).rejects.toThrow('artifacts_rebuilt already exists');

  await runSql(db, 'DROP TABLE artifacts_rebuilt');
  await runMigrationsTo(db, '076_add_set_move_checkpoints');

  const tickets = await runSql(db, 'SELECT checkpoints FROM move_tickets');

  expect(tickets).toStrictEqual([]);
});

test('it refuses a ticket with a negative count of checkpoints', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '076_add_set_move_checkpoints');

  const insert = runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, checkpoints)
     VALUES ('t1', 'aa', 'web', 1, 1, 2, -1)`,
  );

  await expect(insert).rejects.toThrow();
});
