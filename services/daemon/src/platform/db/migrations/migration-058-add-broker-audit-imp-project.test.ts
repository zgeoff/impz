import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '057_add_imp_owner_project_labels');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at, arch)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1, 'x86_64')
  `.execute(db);

  await sql`
    INSERT INTO imps
      (id, name, project, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at,
       last_active_at, jail_uid)
    VALUES
      ('imp-1', 'dev', 'shop', 'img-old', 'sha256:aaaa', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1,
       900001)
  `.execute(db);

  return { db };
}

test('it gives a broker audit row the project of its imp', async () => {
  const ctx = await setupTest();

  await sql`
    INSERT INTO broker_audit
      (imp_id, imp_name, secret_name, at, method, host, path, status, request_bytes,
       response_bytes, duration_ms)
    VALUES
      ('imp-1', 'dev', 'gh', 1, 'GET', 'api.github.com', '/user', 200, 0, 0, 0),
      ('gone', 'old', 'gh', 2, 'GET', 'api.github.com', '/user', 200, 0, 0, 0)
  `.execute(ctx.db);

  await runMigrations(ctx.db);

  const rows = await ctx.db
    .selectFrom('broker_audit')
    .select(['imp_id', 'imp_project'])
    .orderBy('id')
    .execute();

  expect(rows).toStrictEqual([
    { imp_id: 'imp-1', imp_project: 'shop' },
    { imp_id: 'gone', imp_project: null },
  ]);
});
