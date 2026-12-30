import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import invariant from 'tiny-invariant';
import { readSecret } from '../../platform/db/create-checked-grant';
import { runMigrationsTo } from '../../platform/db/run-migrations';
import { writeConsistentCopy } from '../../platform/db/write-database-copy';
import { loadTokenStore } from '../../services/access/auth/token-store';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { createRestoredAccess } from './create-restored-access';

async function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impd-restored-access-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const host = await createTestDatabase();

  const tokens = await loadTokenStore({
    hostId: 'test',
    removeGrants: () => Promise.resolve(),
    db: host.db,
    rootToken: 'root-secret',
    now: Date.now,
    onRemove: () => {},
    isFileKey: () => false,
  });

  return { db: host.db, tokens, copyPath: join(directory, 'copy.sqlite') };
}

test('it writes the copy’s secrets and tokens, each secret with its generation and value file', async () => {
  const ctx = await setupTest();
  const source = await createTestDatabase();

  const secret = await seedSecret(source, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.0123456789abcdef',
  });

  invariant(secret);

  await writeTokenRecord(
    source.db,
    buildMockTokenRecord({
      name: 'agent',
      scope: 'manage',
      imps: ['dev'],
      grantable: [{ name: 'gh', generation: secret.generation }],
    }),
    [],
  );

  await writeConsistentCopy(source.db, ctx.copyPath);

  const result = await createRestoredAccess(ctx.db, ctx.tokens, openDatabaseFile, ctx.copyPath);
  const restored = await readSecret(ctx.db, 'gh');

  expect(result).toStrictEqual({ tokens: ['agent'], secrets: ['gh'], skipped: [] });
  expect(restored).toStrictEqual(secret);
});

test('it keeps this host’s own secret under a name the copy has', async () => {
  const ctx = await setupTest();
  const source = await createTestDatabase();

  await seedSecret(source, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.0123456789abcdef',
  });

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.here' });
  await writeConsistentCopy(source.db, ctx.copyPath);

  const result = await createRestoredAccess(ctx.db, ctx.tokens, openDatabaseFile, ctx.copyPath);
  const kept = await readSecret(ctx.db, 'gh');

  expect(result.secrets).toStrictEqual([]);
  expect(kept?.valueFile).toBe('gh.here');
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

  const result = await createRestoredAccess(ctx.db, ctx.tokens, openDatabaseFile, ctx.copyPath);
  const restored = await readSecret(ctx.db, 'gh');

  expect(result).toStrictEqual({ tokens: ['agent'], secrets: ['gh'], skipped: [] });
  expect(restored?.generation).toMatch(/^[0-9a-f]{32}$/v);

  expect(ctx.tokens.findById('tok0123456789abc')?.grants).toStrictEqual([
    { scope: 'exec', on: 'all' },
  ]);
});

test('it refuses a copy from a newer impd and writes nothing', async () => {
  const ctx = await setupTest();
  const source = await createTestDatabase();

  await seedSecret(source, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });

  await runSql(
    source.db,
    `INSERT INTO kysely_migration (name, timestamp)
    VALUES ('999_from_a_newer_impd', '2030-01-01T00:00:00.000Z')`,
  );

  await writeConsistentCopy(source.db, ctx.copyPath);

  const tokens = { createRestored: mock() };

  await expect(
    createRestoredAccess(ctx.db, tokens, openDatabaseFile, ctx.copyPath),
  ).rejects.toThrow(
    /the database is at migration 999_from_a_newer_impd, newer than this impd's last/v,
  );

  const found = await readSecret(ctx.db, 'gh');

  expect(found).toBeUndefined();
  expect(tokens.createRestored).not.toHaveBeenCalled();
});

test('it leaves out a secret whose value file names a path outside the secrets directory', async () => {
  const ctx = await setupTest();
  const source = await createTestDatabase();

  await seedSecret(source, { name: 'gh', kind: 'static', rules: [], valueFile: '../token' });

  await seedSecret(source, {
    name: 'npm',
    kind: 'static',
    rules: [],
    valueFile: 'npm.0123456789abcdef',
  });

  await writeConsistentCopy(source.db, ctx.copyPath);

  const result = await createRestoredAccess(ctx.db, ctx.tokens, openDatabaseFile, ctx.copyPath);
  const found = await readSecret(ctx.db, 'gh');

  expect(result).toStrictEqual({
    tokens: [],
    secrets: ['npm'],
    skipped: [{ name: 'gh', reason: 'secret gh: its value file is not a name impd gives' }],
  });

  expect(found).toBeUndefined();
});

test('it restores a token with its grants from a copy that has them', async () => {
  const ctx = await setupTest();
  const source = await createTestDatabase();

  await writeTokenRecord(
    source.db,
    buildMockTokenRecord({
      name: 'agent',
      scope: 'exec',
      imps: [],
      grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    }),
    [],
  );

  await writeConsistentCopy(source.db, ctx.copyPath);
  await createRestoredAccess(ctx.db, ctx.tokens, openDatabaseFile, ctx.copyPath);

  expect(ctx.tokens.list().map((token) => token.grants)).toStrictEqual([
    [{ scope: 'exec', on: { projects: ['shop'] } }],
  ]);
});
