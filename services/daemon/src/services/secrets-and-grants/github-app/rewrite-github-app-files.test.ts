import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_PRESETS } from '@impz/api';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { buildMockGithubAppKey } from '../../../test-utils/services/build-mock-github-app-key';
import { openSecretFiles } from '../../../test-utils/services/open-secret-files';
import { formatOAuthState } from '../oauth/parse-oauth-state';
import { buildValueFile } from '../secrets/secret-files';
import { parseGithubAppFile } from './github-app-file';
import { rewriteGithubAppFiles } from './rewrite-github-app-files';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'rewrite-github-app-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const testDatabase = await createTestDatabase();
  const storage = await openStandaloneSecretTables(testDatabase.db);

  const files = openSecretFiles(dataDir);

  return {
    db: testDatabase.db,
    files,
    deps: { storage, files, log: buildImpdLog('broker') },
    createGithubAppSecret: async (name: string, content: string) => {
      const valueFile = buildValueFile(name);

      files.write(valueFile, content);

      await seedSecret(testDatabase, {
        name,
        kind: 'github-app',
        rules: SECRET_PRESETS.github.rules,
        env: SECRET_PRESETS.github.env,
        githubApp: { clientID: 'Iv1.fakeclient' },
        valueFile,
      });

      return valueFile;
    },
  };
}

test('it rewrites a value file that holds an installation token as the key and the last outcome, without the token', async () => {
  const ctx = await setupTest();

  const valueFile = await ctx.createGithubAppSecret(
    'app',
    formatOAuthState({
      // oxlint-disable-next-line id-length -- `v` is the state file's version field
      v: 1,
      refreshToken: 'fake-private-key',
      accessToken: 'ghs_SECRETTOKEN',
      idToken: null,
      expiresAt: 2000,
      refreshedAt: 1000,
      status: 'ready',
      error: null,
    }),
  );

  await rewriteGithubAppFiles(ctx.deps);

  const text = ctx.files.read(valueFile) ?? '';

  expect(text).not.toInclude('ghs_SECRETTOKEN');

  expect(parseGithubAppFile(text)).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    privateKey: 'fake-private-key',
    status: 'ready',
    lastMintAt: 1000,
    error: null,
  });
});

test('it rewrites a value file whose last refresh failed after a good one as a failed mint', async () => {
  const ctx = await setupTest();

  const valueFile = await ctx.createGithubAppSecret(
    'app',
    formatOAuthState({
      // oxlint-disable-next-line id-length -- `v` is the state file's version field
      v: 1,
      refreshToken: 'fake-private-key',
      accessToken: 'ghs_SECRETTOKEN',
      idToken: null,
      expiresAt: 2000,
      refreshedAt: 123,
      status: 'ready',
      error: 'HTTP 503',
    }),
  );

  await rewriteGithubAppFiles(ctx.deps);

  expect(parseGithubAppFile(ctx.files.read(valueFile) ?? '')).toMatchObject({
    status: 'failed',
    lastMintAt: 123,
    error: 'HTTP 503',
  });
});

test('it leaves a value file that is already in the new format as it is', async () => {
  const ctx = await setupTest();

  const content = JSON.stringify({
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    privateKey: 'fake-private-key',
    status: 'failed',
    lastMintAt: 5,
    error: 'HTTP 404 from GitHub',
  });

  const valueFile = await ctx.createGithubAppSecret('app', content);

  await rewriteGithubAppFiles(ctx.deps);

  expect(ctx.files.read(valueFile)).toBe(content);
});

test('it leaves the value file of an oauth secret alone', async () => {
  const ctx = await setupTest();

  const valueFile = buildValueFile('codex');

  const content = formatOAuthState({
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    refreshToken: 'fake-refresh',
    accessToken: 'fake-access',
    idToken: null,
    expiresAt: 2000,
    refreshedAt: 1000,
    status: 'ready',
    error: null,
  });

  ctx.files.write(valueFile, content);

  await seedSecret(ctx, {
    name: 'codex',
    kind: 'oauth',
    rules: [buildMockBrokerRule()],
    oauth: { tokenUrl: 'https://auth.example.com/token', clientID: 'c', tokenFormat: 'form' },
    valueFile,
  });

  await rewriteGithubAppFiles(ctx.deps);

  expect(ctx.files.read(valueFile)).toBe(content);
});

test('it rewrites a file kept aside that holds a private key and an installation token, without the token', async () => {
  const ctx = await setupTest();

  const key = buildMockGithubAppKey().privateKeyPem;

  ctx.files.write(
    'app.0123',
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

  const kept = ctx.files.keepOrphansExcept(new Set(), new Date('2026-10-04T05:30:00.000Z'));

  await rewriteGithubAppFiles(ctx.deps);

  const text = await readFile(join(kept.directory ?? '', 'app.0123'), 'utf8');

  expect(parseGithubAppFile(text)).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the state file's version field
    v: 1,
    privateKey: key,
    status: 'ready',
    lastMintAt: 1000,
    error: null,
  });
});

test.each([
  [
    'an oauth secret’s state',
    formatOAuthState({
      // oxlint-disable-next-line id-length -- `v` is the state file's version field
      v: 1,
      refreshToken: 'fake-refresh',
      accessToken: 'fake-access',
      idToken: null,
      expiresAt: 2000,
      refreshedAt: 1000,
      status: 'ready',
      error: null,
    }),
  ],
  ['text it cannot parse', 'not json'],
])('it leaves a file no row names that holds %s as it is', async (_kind, content) => {
  const ctx = await setupTest();

  ctx.files.write('orphan.0123', content);

  await rewriteGithubAppFiles(ctx.deps);

  expect(ctx.files.read('orphan.0123')).toBe(content);
});

test('it skips a github-app secret whose value file is missing', async () => {
  const ctx = await setupTest();
  const valueFile = await ctx.createGithubAppSecret('app', 'x');

  ctx.files.remove(valueFile);

  await rewriteGithubAppFiles(ctx.deps);

  expect(ctx.files.read(valueFile)).toBeNull();
});
