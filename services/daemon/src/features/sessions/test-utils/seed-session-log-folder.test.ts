import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedSessionLogFolder } from './seed-session-log-folder';

test.each([
  { folder: undefined, legacy: 0 },
  { folder: 'a'.repeat(32), legacy: 1 },
])('it seeds a folder with legacy flag $legacy', async (row) => {
  const ctx = await createTestDatabase();

  await runSql(
    ctx.db,
    `INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('test', 'test', 'stopped', 1, 512, 2, 'test', 1, 1)`,
  );

  const directory = await seedSessionLogFolder(ctx.db, {
    dataDir: '/test',
    impID: 'test',
    ...(row.folder === undefined ? {} : { legacyFolder: row.folder }),
  });

  const folders = await ctx.db.selectFrom('session_log_folders').selectAll().execute();

  expect(folders).toStrictEqual([
    {
      imp_id: 'test',
      folder: row.folder ?? expect.stringMatching(/^[0-9a-f]{32}$/u),
      legacy: row.legacy,
    },
  ]);

  expect(directory).toBe(`/test/session-logs/${folders[0]?.folder ?? ''}`);
});
