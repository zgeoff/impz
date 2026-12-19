import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '078_end_stream_moves');

  await runSql(
    db,
    `INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
     VALUES ('i1', 'web', 'img', 'sha256:aaaa', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1)`,
  );

  return { db };
}

test('it drops the installation ID from each github-app secret and keeps its App and permissions', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO secrets (name, kind, rules, env, generation, value_file, github_app, created_at)
     VALUES ('gh', 'github-app', '[]', '[]', 'g1', 'f1',
       '{"clientId":"Iv1.fake","installationId":"4242","permissions":{"contents":"read"}}', 1)`,
  );

  await runMigrations(ctx.db);

  const rows = await runSql(ctx.db, 'SELECT github_app FROM secrets');

  expect(rows).toStrictEqual([
    { github_app: '{"clientId":"Iv1.fake","permissions":{"contents":"read"}}' },
  ]);
});

test('it clears the scope and repo pins of a grant whose scope names no owner, and leaves other grants', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO secrets (name, kind, rules, env, generation, value_file, github_app, created_at)
     VALUES
       ('gh', 'github-app', '[]', '[]', 'g1', 'f1', '{"clientId":"Iv1.fake","installationId":"4242"}', 1),
       ('tok', 'static', '[]', '[]', 'g2', 'f2', NULL, 1)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO grants (imp_id, secret_name, secret_generation, scope, repo_pins)
     VALUES
       ('i1', 'gh', 'g1', '{"kind":"github-app","repositories":["widgets"]}', '[["widgets",1000]]'),
       ('i1', 'tok', 'g2', NULL, NULL)`,
  );

  await runMigrations(ctx.db);

  const rows = await runSql(
    ctx.db,
    'SELECT secret_name, scope, repo_pins FROM grants ORDER BY secret_name',
  );

  expect(rows).toStrictEqual([
    { secret_name: 'gh', scope: null, repo_pins: null },
    { secret_name: 'tok', scope: null, repo_pins: null },
  ]);
});
