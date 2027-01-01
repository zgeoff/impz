import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { runMigrationsTo } from '../platform/db/run-migrations';
import { writeConsistentCopy } from '../platform/db/write-database-copy';
import { createUnmigratedDatabase } from '../test-utils/platform/create-unmigrated-database';
import { runSql } from '../test-utils/platform/run-sql';
import { seedOpenSignIn } from '../test-utils/platform/seed-open-sign-in';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  const directory = mkdtempSync(join(tmpdir(), 'impd-copied-parts-'));

  onTestFinished(async () => {
    await stack.disposeAsync();

    rmSync(directory, { recursive: true, force: true });
  });

  const host = await startTestImpd(stack);

  return { ...host.impd.backupWork, db: host.db, copyPath: join(directory, 'copy.sqlite') };
}

test('it brings the secrets back before the tokens, which can name them', async () => {
  const ctx = await setupTest();

  expect(ctx.hostParts.others.map((part) => part.name)).toStrictEqual(['secrets', 'access']);
});

test('it migrates a copy from an older impd forward before it reads the copy', async () => {
  const ctx = await setupTest();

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

  const copy = await ctx.openCopy(ctx.copyPath);

  onTestFinished(() => copy.close());

  const parts = await copy.readParts();

  expect(parts).toStrictEqual({
    secrets: [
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
    access: {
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
  });
});

test('it keeps the token of an open sign-in out of a copy of the database', async () => {
  const ctx = await setupTest();

  const token = 'sign-in-token-for-a-backup-test';

  await seedOpenSignIn(ctx, token);

  await ctx.database.writeCopy(ctx.copyPath);

  const bytes = await Bun.file(ctx.copyPath).arrayBuffer();

  expect(Buffer.from(bytes).includes(token)).toBeFalse();
});
