import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it gives a grant of a github-app secret the whole installation and leaves other grants without a scope', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '074_add_set_ticket_format');

  await runSql(
    db,
    `INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
     VALUES ('i1', 'web', 'img', 'sha256:aaaa', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1)`,
  );

  await runSql(
    db,
    `INSERT INTO secrets (name, kind, rules, env, generation, value_file, created_at)
     VALUES ('gh', 'github-app', '[]', '[]', 'g1', 'f1', 1), ('tok', 'static', '[]', '[]', 'g2', 'f2', 1)`,
  );

  await runSql(
    db,
    `INSERT INTO grants (imp_id, secret_name, secret_generation)
     VALUES ('i1', 'gh', 'g1'), ('i1', 'tok', 'g2')`,
  );

  await runMigrationsTo(db, '075_add_grant_scope');

  const rows = await runSql(
    db,
    'SELECT secret_name, scope, repo_pins FROM grants ORDER BY secret_name',
  );

  expect(rows).toStrictEqual([
    {
      secret_name: 'gh',
      scope: '{"kind":"github-app","repositories":"all"}',
      repo_pins: null,
    },
    { secret_name: 'tok', scope: null, repo_pins: null },
  ]);
});
