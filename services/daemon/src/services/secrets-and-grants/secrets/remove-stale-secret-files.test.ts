import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { openHostDatabase } from '../../../impd/open-host-database';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { writeConsistentCopy } from '../../../platform/db/write-database-copy';
import { seedFileRemoval } from '../../../test-utils/platform/seed-file-removal';
import { buildMockGithubAppKey } from '../../../test-utils/services/build-mock-github-app-key';
import { parseGithubAppFile } from '../github-app/github-app-file';
import { formatOAuthState } from '../oauth/parse-oauth-state';
import { listFileRemovals } from '../storage/list-file-removals';
import { readSecret } from '../storage/read-secret';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const clock = { nowMs: Date.now() };

  const harness = await startTestImpd(stack, { brokerNow: () => clock.nowMs });
  const secretTables = await openStandaloneSecretTables(harness.db);

  return Object.assign(harness, { stack, secretTables, brokerClock: clock });
}

test('it keeps aside a value no row of an older database names', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'early', kind: 'github', value: 'ghp_EARLY' });

  const copyPath = join(ctx.dataDir, 'older.sqlite');

  await writeConsistentCopy(ctx.db, copyPath);

  await ctx.client.secrets.add({ name: 'late', kind: 'npm', value: 'npm_LATE' });

  const late = await readSecret(ctx.secretTables, 'late');

  invariant(late);

  await ctx.impd.stop({ sleepImps: false, deadlineMs: 0 });

  const restored = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    openDatabase: (now) => openHostDatabase(new Database(copyPath), now),
    brokerNow: () => Date.parse('2026-10-04T05:30:00.000Z'),
  });

  const kept = join(ctx.dataDir, 'secrets', '.orphaned', '2026-10-04T05-30-00.000Z');

  const value = await readFile(join(kept, late.valueFile), 'utf8');
  const left = await readdir(join(ctx.dataDir, 'secrets'));

  expect(value).toBe('npm_LATE');
  expect(left).toIncludeSameMembers(['.orphaned', expect.toStartWith('early.')]);

  expect(restored.logs.filter((line) => line.includes('impd.broker'))).toStrictEqual([
    `INFO impd.broker kept secret value file ${late.valueFile}, which no database row names, in ${kept}`,
    expect.toStartWith('INFO impd.broker credential broker on :'),
  ]);
});

test('it keeps aside a github-app value file no row names without its installation token', async () => {
  const ctx = await setupTest();

  const key = buildMockGithubAppKey().privateKeyPem;

  await ctx.impd.stop({ sleepImps: false, deadlineMs: 0 });

  await writeFile(
    join(ctx.dataDir, 'secrets', 'app.0123'),
    formatOAuthState({
      // oxlint-disable-next-line id-length -- `v` is the state file's version field
      v: 1,
      refreshToken: key,
      accessToken: 'ghs_SECRETTOKEN',
      idToken: null,
      expiresAt: 2000,
      refreshedAt: 1000,
      status: 'ready',
      error: null,
    }),
  );

  ctx.brokerClock.nowMs = Date.parse('2026-10-04T05:30:00.000Z');

  await ctx.restartImpd();

  const text = await readFile(
    join(ctx.dataDir, 'secrets', '.orphaned', '2026-10-04T05-30-00.000Z', 'app.0123'),
    'utf8',
  );

  expect(parseGithubAppFile(text)).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    privateKey: key,
    status: 'ready',
    lastMintAt: 1000,
    error: null,
  });
});

test('it removes the old file of a delete that stopped before removing it, on the next start', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gone', kind: 'github', value: 'ghp_OLD' });

  const saved = await readSecret(ctx.secretTables, 'gone');

  invariant(saved);

  const oldFile = join(ctx.dataDir, 'secrets', saved.valueFile);

  // a directory where the value file was: the delete's removal of it fails
  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await ctx.impd.secrets.removeSecret('gone');
  await ctx.impd.stop({ sleepImps: false, deadlineMs: 0 });

  await rm(oldFile, { recursive: true });
  await writeFile(oldFile, 'ghp_OLD');

  await ctx.restartImpd();

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const recorded = await listFileRemovals(ctx.secretTables);

  expect(files).toStrictEqual([]);
  expect(recorded).toStrictEqual([]);
});

test('it removes the old file of a replace that stopped before removing it, on the next start', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gone', kind: 'github', value: 'ghp_OLD' });

  const saved = await readSecret(ctx.secretTables, 'gone');

  invariant(saved);

  const oldFile = join(ctx.dataDir, 'secrets', saved.valueFile);

  // a directory where the value file was: the replace's removal of it fails
  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await ctx.client.secrets.add({ name: 'gone', kind: 'github', value: 'ghp_NEW', replace: true });
  await ctx.impd.stop({ sleepImps: false, deadlineMs: 0 });

  await rm(oldFile, { recursive: true });
  await writeFile(oldFile, 'ghp_OLD');

  await ctx.restartImpd();

  const current = await readSecret(ctx.secretTables, 'gone');

  invariant(current);

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const recorded = await listFileRemovals(ctx.secretTables);

  expect(files).toStrictEqual([current.valueFile]);
  expect(recorded).toStrictEqual([]);
});

test('it keeps the record of a file whose removal fails again, and keeps the file aside of the orphans', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gone', kind: 'github', value: 'ghp_OLD' });

  const saved = await readSecret(ctx.secretTables, 'gone');

  invariant(saved);

  const oldFile = join(ctx.dataDir, 'secrets', saved.valueFile);

  // a directory where the value file was: every removal of it fails
  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await ctx.impd.secrets.removeSecret('gone');
  await ctx.impd.stop({ sleepImps: false, deadlineMs: 0 });

  const logged = ctx.logs.length;

  await ctx.restartImpd();

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const recorded = await listFileRemovals(ctx.secretTables);

  expect(files).toStrictEqual([saved.valueFile]);
  expect(recorded).toStrictEqual([saved.valueFile]);

  expect(ctx.logs.slice(logged).filter((line) => line.includes('impd.broker'))).toStrictEqual([
    expect.toStartWith('WARNING impd.broker could not remove an old secret value file: '),
    expect.toStartWith('INFO impd.broker credential broker on :'),
  ]);
});

test('it never removes a recorded file that a row still names', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'kept', kind: 'github', value: 'ghp_KEPT' });

  const saved = await readSecret(ctx.secretTables, 'kept');

  invariant(saved);

  await ctx.impd.stop({ sleepImps: false, deadlineMs: 0 });

  await seedFileRemoval(ctx, saved.valueFile);

  await ctx.restartImpd();

  const value = await readFile(join(ctx.dataDir, 'secrets', saved.valueFile), 'utf8');
  const recorded = await listFileRemovals(ctx.secretTables);

  expect(value).toBe('ghp_KEPT');
  expect(recorded).toStrictEqual([]);
});
