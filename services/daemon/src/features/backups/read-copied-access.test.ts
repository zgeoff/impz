import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { runMigrationsTo } from '../../platform/db/run-migrations';
import { writeConsistentCopy } from '../../platform/db/write-database-copy';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { readCopiedAccess } from './read-copied-access';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impd-copied-access-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { copyPath: join(directory, 'copy.sqlite') };
}

test('it migrates a copy from an older impd forward before it reads the copy', async () => {
  const ctx = setupTest();
  const source = createUnmigratedDatabase();

  await runMigrationsTo(source, '019_add_imp_max_memory');

  await runSql(
    source,
    `INSERT INTO secrets (name, kind, rules, created_at)
    VALUES ('gh', 'github', '[]', 1790000000000)`,
  );

  await runSql(
    source,
    `INSERT INTO tokens (id, name, secret_hash, scope, imps, created_at)
    VALUES ('tok0123456789abc', 'agent', ?, 'exec', NULL, 1790000000000)`,
    ['ab'.repeat(32)],
  );

  await writeConsistentCopy(source, ctx.copyPath);

  const parts = await readCopiedAccess(openDatabaseFile, ctx.copyPath, Date.now);

  expect(parts).toStrictEqual({
    secrets: {
      files: [],
      value: [
        {
          name: 'gh',
          kind: 'static',
          rules: [],
          env: ['GH_TOKEN', 'GITHUB_TOKEN'],
          generation: expect.stringMatching(/^[0-9a-f]{32}$/v),
          valueFile: 'gh',
          githubApp: null,
          oauth: null,
          createdAtMs: 1_790_000_000_000,
        },
      ],
    },
    tokens: {
      files: [],
      value: {
        tokens: [
          {
            id: 'tok0123456789abc',
            name: 'agent',
            secretHash: 'ab'.repeat(32),
            scope: 'exec',
            imps: null,
            grants: null,
            grantable: [],
            imageRefPrefix: null,
            createdAtMs: 1_790_000_000_000,
          },
        ],
        keys: [],
      },
    },
  });
});

test('it refuses a copy from a newer impd', async () => {
  const ctx = setupTest();

  const source = await createTestDatabase();

  await runSql(
    source.db,
    `INSERT INTO kysely_migration (name, timestamp)
    VALUES ('999_from_a_newer_impd', '2030-01-01T00:00:00.000Z')`,
  );

  await writeConsistentCopy(source.db, ctx.copyPath);

  await expect(readCopiedAccess(openDatabaseFile, ctx.copyPath, Date.now)).rejects.toThrow(
    /the database is at migration 999_from_a_newer_impd, newer than this impd's last/v,
  );
});
