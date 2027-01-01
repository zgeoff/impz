import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { buildMockOAuthConfig } from '@impz/api/test-utils/build-mock-oauth-config';
import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { buildFakeInstallationTokens } from '../../../test-utils/services/build-fake-installation-tokens';
import { buildMockCredential } from '../../../test-utils/services/build-mock-credential';
import { openSecretFiles } from '../../../test-utils/services/open-secret-files';
import { revokeGrant } from '../../../test-utils/services/revoke-grant';
import { seedGrant } from '../../../test-utils/services/seed-grant';
import { buildPendingState, formatOAuthState } from '../oauth/parse-oauth-state';
import { createCredentials } from './create-credentials';

async function setupTest() {
  const database = await createTestDatabase();
  const dataDir = await mkdtemp(join(tmpdir(), 'impz-credentials-'));

  onTestFinished(() => rm(dataDir, { recursive: true }));

  const files = openSecretFiles(dataDir);

  const tokens = buildFakeInstallationTokens([
    { kind: 'token', value: 'ghs_SECRETTOKEN', expiresAt: Date.now() + 3_600_000 },
  ]);

  const refreshAfterRejection = mock<
    (name: string, refreshedAt: number | null) => Promise<boolean>
  >(() => Promise.resolve(true));

  const imp = await createImp(database.db, buildMockNewImp({ name: 'dev' }));
  const storage = await openStandaloneSecretTables(database.db);

  const deps = { storage, files, tokens: tokens.tokens, refreshAfterRejection };

  return {
    ...database,
    files,
    tokens,
    refreshAfterRejection,
    imp,
    deps,
    credentials: createCredentials(deps),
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

  const found: unknown = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.example.com',
    method: 'GET',
    path: '/v2',
  });

  expect(found).toStrictEqual({
    secret: 'api',
    headers: { 'x-key': 'Bearer sk-synthetic-ready' },
    origin: 'https://api.example.com',
    wantsIdentity: false,
    isFiltered: true,
  });
});

test('it answers with the origin and the identity that the rule asks for', async () => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-origin');

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [
      buildMockBrokerRule({
        host: 'tasks.imp.internal',
        upstream: 'http://172.17.0.1:18081',
        header: 'authorization',
        scheme: 'bearer',
        identity: true,
      }),
    ],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api');

  const found: unknown = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'tasks.imp.internal',
    method: 'GET',
    path: '/',
  });

  expect(found).toStrictEqual({
    secret: 'api',
    headers: { authorization: 'Bearer sk-synthetic-origin' },
    origin: 'http://172.17.0.1:18081',
    wantsIdentity: true,
    isFiltered: false,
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

test('it refuses a request outside the filter, with no value', async () => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-outside');

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api', { filter: { methods: ['GET'] } });

  const found: unknown = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.example.com',
    method: 'POST',
    path: '/v2',
  });

  expect(found).toStrictEqual({
    kind: 'refused',
    code: 'FORBIDDEN',
    message: 'the grant for api.example.com does not cover POST /v2',
  });
});

test('it mints no token for a request outside the filter of a github-app grant', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile: 'app.a1',
  });

  await seedGrant(ctx, 'dev', 'app', {
    filter: { methods: ['GET'] },
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const found: unknown = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.github.com',
    method: 'POST',
    path: '/repos/octo-org/widgets/issues',
  });

  expect(found).toStrictEqual({
    kind: 'refused',
    code: 'FORBIDDEN',
    message: 'the grant for api.github.com does not cover POST /repos/octo-org/widgets/issues',
  });

  expect(ctx.tokens.reads).toStrictEqual([]);
});

test.each([
  [422, 'actions is not granted', 'HTTP 422: actions is not granted'],
  [null, 'GitHub gave no answer', 'GitHub gave no answer'],
])(
  'it refuses a request whose token GitHub did not mint, with its status %p and its message',
  async (status, message, expected) => {
    const ctx = await setupTest();

    await seedSecret(ctx, {
      name: 'app',
      kind: 'github-app',
      rules: [buildMockBrokerRule({ host: 'api.github.com' })],
      githubApp: { clientID: 'Iv1.fakeclient' },
      valueFile: 'app.a1',
    });

    await seedGrant(ctx, 'dev', 'app', {
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    });

    const failing = buildFakeInstallationTokens([
      { kind: 'failed', status, message, error: message },
    ]);

    const credentials = createCredentials({ ...ctx.deps, tokens: failing.tokens });

    const found: unknown = await credentials.readCredential(ctx.imp.id, {
      host: 'api.github.com',
      method: 'GET',
      path: '/user',
    });

    expect(found).toStrictEqual({ kind: 'refused', code: 'BAD_GATEWAY', message: expected });
  },
);

test('it finds no credential when the grant goes while its token is minted', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile: 'app.a1',
  });

  await seedGrant(ctx, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const credentials = createCredentials({
    ...ctx.deps,
    tokens: {
      read: async (...args) => {
        await revokeGrant(ctx, 'dev', 'app');

        return ctx.tokens.tokens.read(...args);
      },
      reject: ctx.tokens.tokens.reject,
    },
  });

  const found = await credentials.readCredential(ctx.imp.id, {
    host: 'api.github.com',
    method: 'GET',
    path: '/user',
  });

  expect(found).toBeNull();
  expect(ctx.tokens.reads).toHaveLength(1);
});

test('it answers that no other credential replaces a rejected static one', async () => {
  const ctx = await setupTest();

  ctx.files.write('api.a1', 'sk-synthetic-rejected');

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

  invariant(found !== null && !isRefused(found));

  const mayGoAgain = await ctx.credentials.rejectCredential(found);

  expect(mayGoAgain).toBeFalse();
  expect(ctx.refreshAfterRejection).not.toHaveBeenCalled();
});

test.each([[true], [false]])(
  'it refreshes a rejected oauth token by its secret and refresh time, and answers %p with it',
  async (isRefreshed) => {
    const ctx = await setupTest();

    ctx.refreshAfterRejection.mockResolvedValueOnce(isRefreshed);

    ctx.files.write(
      'codex.a1',
      formatOAuthState({
        ...buildPendingState('fake-refresh'),
        accessToken: 'fake-access',
        refreshedAt: 1000,
        status: 'ready',
      }),
    );

    await seedSecret(ctx, {
      name: 'codex',
      kind: 'oauth',
      rules: [buildMockBrokerRule({ host: 'api.example.com' })],
      oauth: buildMockOAuthConfig(),
      valueFile: 'codex.a1',
    });

    await seedGrant(ctx, 'dev', 'codex');

    const found = await ctx.credentials.readCredential(ctx.imp.id, {
      host: 'api.example.com',
      method: 'GET',
      path: '/',
    });

    invariant(found !== null && !isRefused(found));

    const mayGoAgain = await ctx.credentials.rejectCredential(found);

    expect(mayGoAgain).toBe(isRefreshed);
    expect(ctx.refreshAfterRejection).toHaveBeenCalledExactlyOnceWith('codex', 1000);
  },
);

test('it answers that a request may not go again when its grant goes during the refresh', async () => {
  const ctx = await setupTest();

  ctx.refreshAfterRejection.mockImplementationOnce(async () => {
    await revokeGrant(ctx, 'dev', 'codex');

    return true;
  });

  ctx.files.write(
    'codex.a1',
    formatOAuthState({
      ...buildPendingState('fake-refresh'),
      accessToken: 'fake-access',
      refreshedAt: 1000,
      status: 'ready',
    }),
  );

  await seedSecret(ctx, {
    name: 'codex',
    kind: 'oauth',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig(),
    valueFile: 'codex.a1',
  });

  await seedGrant(ctx, 'dev', 'codex');

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.example.com',
    method: 'GET',
    path: '/',
  });

  invariant(found !== null && !isRefused(found));

  const mayGoAgain = await ctx.credentials.rejectCredential(found);

  expect(mayGoAgain).toBeFalse();
});

test('it forgets a rejected installation token, and answers that the request may go again', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile: 'app.a1',
  });

  await seedGrant(ctx, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.github.com',
    method: 'GET',
    path: '/user',
  });

  invariant(found !== null && !isRefused(found));

  const mayGoAgain = await ctx.credentials.rejectCredential(found);

  expect(mayGoAgain).toBeTrue();
  expect(ctx.tokens.rejections).toStrictEqual(['ghs_SECRETTOKEN']);
});

test('it forgets a rejected installation token whose grant is gone, and mints no other', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile: 'app.a1',
  });

  await seedGrant(ctx, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const found = await ctx.credentials.readCredential(ctx.imp.id, {
    host: 'api.github.com',
    method: 'GET',
    path: '/user',
  });

  invariant(found !== null && !isRefused(found));

  await revokeGrant(ctx, 'dev', 'app');

  const mayGoAgain = await ctx.credentials.rejectCredential(found);

  expect(mayGoAgain).toBeFalse();
  expect(ctx.tokens.rejections).toStrictEqual(['ghs_SECRETTOKEN']);
  expect(ctx.tokens.reads).toHaveLength(1);
});

test('it answers false for a credential that it did not give out', async () => {
  const ctx = await setupTest();
  const mayGoAgain = await ctx.credentials.rejectCredential(buildMockCredential());

  expect(mayGoAgain).toBeFalse();
});
