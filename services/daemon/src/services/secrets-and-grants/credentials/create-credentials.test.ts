import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import invariant from 'tiny-invariant';
import { createImp } from '../../../platform/db/list-imps';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { buildFakeInstallationTokens } from '../../../test-utils/network/build-fake-installation-tokens';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { revokeGrant } from '../../../test-utils/secrets/revoke-grant';
import { seedGrant } from '../../../test-utils/secrets/seed-grant';
import { createSecretFiles } from '../secrets/secret-files';
import { createCredentials } from './create-credentials';

async function setupTest() {
  const database = await createTestDatabase();
  const dataDir = await mkdtemp(join(tmpdir(), 'impz-credentials-'));

  onTestFinished(() => rm(dataDir, { recursive: true }));

  const files = createSecretFiles(dataDir);

  const tokens = buildFakeInstallationTokens([
    { kind: 'token', value: 'ghs_SECRETTOKEN', expiresAt: Date.now() + 3_600_000 },
  ]);

  const imp = await createImp(database.db, buildMockNewImp({ name: 'dev' }));

  return {
    ...database,
    files,
    tokens,
    imp,
    credentials: createCredentials({ db: database.db, files, tokens: tokens.tokens }),
  };
}

test('it answers a request with the header ready to send', async () => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-ready');

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [buildMockBrokerRule({ host: 'api.example.com', header: 'x-key', scheme: 'bearer' })],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api', { filter: { methods: ['GET'] } });

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.example.com',
    method: 'GET',
    path: '/v2',
  });

  expect(found).toMatchObject({
    secretName: 'api',
    header: 'x-key',
    value: 'Bearer sk-synthetic-ready',
    isFiltered: true,
    oauth: null,
    installation: null,
  });
});

test.each([
  ['a host that no grant serves', { host: 'other.example.com' }],
  ['an imp with no grant', { impID: 'nobody' }],
])('it finds no credential for %s', async (_case, change) => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-none');

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api');

  const asked = { impID: ctx.imp.id, host: 'api.example.com', ...change };

  const found = await ctx.credentials.readCredential(asked.impID, {
    host: asked.host,
    method: 'GET',
    path: '/',
  });

  const isGranted = await ctx.credentials.isGranted(asked.impID, asked.host);

  expect({ found, isGranted }).toStrictEqual({ found: null, isGranted: false });
});

test('it answers that a request is outside the filter, with no value', async () => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-outside');

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api', { filter: { methods: ['GET'] } });

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.example.com',
    method: 'POST',
    path: '/v2',
  });

  expect(found).toStrictEqual({ outsideFilter: true });
});

test('it mints no token for a request outside the filter of a github-app grant', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    githubApp: { clientId: 'Iv1.fakeclient' },
    valueFile: 'app.a1',
  });

  await seedGrant(ctx, 'dev', 'app', {
    filter: { methods: ['GET'] },
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.github.com',
    method: 'POST',
    path: '/repos/octo-org/widgets/issues',
  });

  expect(found).toStrictEqual({ outsideFilter: true });
  expect(ctx.tokens.reads).toStrictEqual([]);
});

test('it says that a credential is current until its grant goes', async () => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-current');

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api');

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.example.com',
    method: 'GET',
    path: '/',
  });

  invariant(found !== null && 'probeCurrent' in found);

  const before = await found.probeCurrent();

  await revokeGrant(ctx, 'dev', 'api');

  const after = await found.probeCurrent();

  expect({ before, after }).toStrictEqual({ before: true, after: false });
});
