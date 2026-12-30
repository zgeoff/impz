import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { buildMockOAuthConfig } from '@impz/api/test-utils/build-mock-oauth-config';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { createReachPolicy } from '../../../host-net/net/reach-policy';
import { readSecret, removeSecret, upsertSecret } from '../../../platform/db/create-checked-grant';
import type { SecretRecord } from '../../../platform/db/create-checked-grant';
import { readImpByName } from '../../../platform/db/list-imps';
import type { LiveGuard } from '../../../platform/db/types';
import { buildCredentialGoneError } from '../../../platform/errors/build-credential-gone-error';
import { createSendWithCA } from '../../../platform/http/send-with-ca';
import { requireLiveCredential } from '../../../services/access/auth/require-live-credential';
import { writeTokenRecord } from '../../../services/access/storage/list-token-records';
import { buildStubHostRoutes } from '../../../test-utils/host-net/build-stub-host-routes';
import { createStubGuestNetwork } from '../../../test-utils/host-net/create-stub-guest-network';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../../test-utils/identity/build-mock-token-record';
import { buildFakeInstallationTokens } from '../../../test-utils/network/build-fake-installation-tokens';
import { buildMockGithubAppKey } from '../../../test-utils/network/build-mock-github-app-key';
import { buildStubBrokerJwt } from '../../../test-utils/network/build-stub-broker-jwt';
import { createStubBrokerTokenEndpoint } from '../../../test-utils/network/create-stub-broker-token-endpoint';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { buildStubLiveGuard } from '../../../test-utils/platform/build-stub-live-guard';
import { createTestImpRightsWriter } from '../../../test-utils/platform/create-test-imp-rights-writer';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedGrantGeneration } from '../../../test-utils/platform/seed-grant-generation';
import { createBroker } from '../broker-service';
import { resolvePublicUpstream } from '../tls/resolve-public-upstream';
import { createSecretStore } from './create-secret-store';
import { createOAuthRefresher } from './oauth-refresher';
import { buildValueFile, createSecretFiles } from './secret-files';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { env: { IMP_IDENTITY_ISSUER: 'imp-host-a' } });

  const reach = createReachPolicy({
    subnet: harness.config.subnet,
    deny: [],
    ipv6: null,
    now: Date.now,
    ...buildStubHostRoutes().deps,
  });

  return Object.assign(harness, { stack, reach });
}

test('it sends the first refresh once the row is committed', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const seen: { row: SecretRecord | undefined } = { row: undefined };

  network.use(
    http.post('https://auth.example.com/oauth/token', async () => {
      seen.row = await readSecret(ctx.db, 'codex');
    }),
  );

  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({
      tokenUrl: 'https://auth.example.com/oauth/token',
      clientId: 'fake-client',
      tokenFormat: 'json',
    }),
  });

  expect(tokens.requests).toStrictEqual([
    {
      contentType: 'application/json',
      accept: 'application/json',
      body: '{"grant_type":"refresh_token","refresh_token":"fake-refresh-0","client_id":"fake-client"}',
      refreshToken: 'fake-refresh-0',
    },
  ]);

  expect(seen.row?.name).toBe('codex');
});

test('it answers a signed-in oauth secret ready, with its account claims only', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  tokens.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    id_token: buildStubBrokerJwt({
      email: 'someone@example.com',
      sub: 'fake-subject',
      at_hash: 'x',
      c_hash: 'x',
      nonce: 'x',
      sid: 'x',
      jti: 'x',
    }),
    expires_in: 3600,
  });

  const config = buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' });

  const added: unknown = await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
  });

  expect(added).toStrictEqual({
    name: 'codex',
    kind: 'oauth',
    rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
    env: [],
    imps: [],
    createdAt: expect.any(Date),
    generation: expect.any(String),
    droppedGrants: 0,
    oauth: {
      ...config,
      status: 'ready',
      expiresAt: expect.any(Date),
      refreshedAt: expect.any(Date),
      error: null,
      idClaims: { email: 'someone@example.com', sub: 'fake-subject' },
    },
  });
});

test('it never shows a token of an oauth secret through the API', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const idToken = buildStubBrokerJwt({ email: 'someone@example.com' });

  tokens.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    id_token: idToken,
    expires_in: 3600,
  });

  const added = await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const listed = await ctx.client.secrets.list();
  const info = await ctx.client.system.info();
  const audit = await ctx.client.audit.list({});
  const calls = await ctx.client.audit.calls({});

  const everything = JSON.stringify([added, listed, info, audit, calls]);

  expect(everything).not.toMatch(/fake-(?:access|refresh)|eyJ/u);
});

test('it stores the rotated tokens in the value file', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  tokens.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    expires_in: 3600,
  });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const secret = await readSecret(ctx.db, 'codex');

  invariant(secret);

  const text = await readFile(join(ctx.dataDir, 'secrets', secret.valueFile), 'utf8');

  const stored: unknown = JSON.parse(text);

  expect(stored).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the OAuth state file's version field
    v: 1,
    refreshToken: 'fake-refresh-1',
    accessToken: 'fake-access-1',
    idToken: null,
    expiresAt: expect.any(Number),
    refreshedAt: expect.any(Number),
    status: 'ready',
    error: null,
  });
});

test('it answers an oauth secret whose first refresh fails pending', async () => {
  const ctx = await setupTest();

  network.use(
    http.post(
      'https://auth.example.com/oauth/token',
      () => HttpResponse.json({ error: 'unavailable' }, { status: 503 }),
      { once: true },
    ),
  );

  const config = buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' });

  const added = await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: config,
  });

  expect(added.oauth).toStrictEqual({
    ...config,
    status: 'pending',
    expiresAt: null,
    refreshedAt: null,
    error: 'HTTP 503',
    idClaims: null,
  });
});

test('it lists an oauth secret whose refresh token is dead as needing a new sign-in', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const config = buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: config,
  });

  const listed = await ctx.client.secrets.list();

  expect(listed[0]?.oauth).toStrictEqual({
    ...config,
    status: 'needs_login',
    expiresAt: null,
    refreshedAt: null,
    error: 'invalid_grant',
    idClaims: null,
  });
});

test('it refuses a preset with rules and stores nothing', async () => {
  const ctx = await setupTest();

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/rpc/secrets/add', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        json: {
          name: 'gh',
          preset: 'github',
          value: 'ghp_x',
          rules: [{ host: 'api.example.com', header: 'authorization', scheme: 'bearer' }],
        },
      }),
    }),
  );

  const body: unknown = await response.json();
  const listed = await ctx.client.secrets.list();

  expect(response.status).toBe(400);

  expect(body).toMatchObject({
    json: { data: { issues: [{ path: [], message: 'Unrecognized key: "rules"' }] } },
  });

  expect(listed).toStrictEqual([]);
});

test('it stores a preset as a static secret with the preset’s rules and variables', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'claude', preset: 'anthropic', value: 'sk-fake' });

  const stored = await readSecret(ctx.db, 'claude');

  expect(stored).toMatchObject({
    kind: 'static',
    rules: [{ host: 'api.anthropic.com', header: 'x-api-key', scheme: 'raw' }],
    env: ['ANTHROPIC_API_KEY'],
    oauth: null,
  });
});

test('it stores an older preset kind name as a static secret with the preset’s rules', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_x' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toMatchObject({
    kind: 'static',
    rules: [
      { host: 'github.com', header: 'authorization', scheme: 'basic', user: 'x-access-token' },
      { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
      { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
    ],
    env: ['GH_TOKEN', 'GITHUB_TOKEN'],
    oauth: null,
  });
});

test('it stores the older kind name custom as a static secret with its rules', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }],
  });

  const stored = await readSecret(ctx.db, 'api');

  expect(stored).toMatchObject({
    kind: 'static',
    rules: [{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }],
    env: [],
    oauth: null,
  });
});

test('it stores a static secret with the variables it names', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'static',
    value: 'v1',
    rules: [{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }],
    env: ['EXAMPLE_TOKEN'],
  });

  const listed = await ctx.client.secrets.list();

  expect(listed[0]?.env).toStrictEqual(['EXAMPLE_TOKEN']);
});

test('it stores an oauth secret with the variables it names', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    env: ['EXAMPLE_TOKEN'],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const listed = await ctx.client.secrets.list();

  expect(listed[0]?.env).toStrictEqual(['EXAMPLE_TOKEN']);
});

test('it rotates an older preset kind name’s secret with a preset and keeps its grants', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_x' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const rotated = await ctx.client.secrets.add({
    name: 'gh',
    preset: 'github',
    value: 'ghp_y',
    replace: true,
  });

  expect(rotated.imps).toStrictEqual(['dev']);
});

test.each([
  [
    'a plain HTTP token URL',
    { tokenUrl: 'http://auth.example.com/token', clientId: 'app_imp', tokenFormat: 'form' },
    'tokenUrl',
  ],
  [
    'a client id with a space',
    { tokenUrl: 'https://auth.example.com/token', clientId: 'has space', tokenFormat: 'form' },
    'clientId',
  ],
  [
    'a token format it does not speak',
    { tokenUrl: 'https://auth.example.com/token', clientId: 'app_imp', tokenFormat: 'xml' },
    'tokenFormat',
  ],
])('it rejects %s', async (_, oauth, field) => {
  const ctx = await setupTest();

  const added = ctx.uncheckedClient.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth,
  });

  await expect(added).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: expect.toPartiallyContain({ path: ['oauth', field] }) },
  });
});

test.each([
  [
    'a token endpoint on the older preset kind github',
    {
      kind: 'github',
      oauth: { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'fake-client' },
    },
    { path: [], message: 'Unrecognized key: "oauth"' },
  ],
  [
    'a token endpoint on the older kind custom',
    {
      kind: 'custom',
      rules: [{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }],
      oauth: { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'fake-client' },
    },
    { path: [], message: 'Unrecognized key: "oauth"' },
  ],
  [
    'a token endpoint on a preset',
    {
      preset: 'github',
      oauth: { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'fake-client' },
    },
    { path: [], message: 'Unrecognized key: "oauth"' },
  ],
  [
    'the older kind custom without rules',
    { kind: 'custom' },
    { path: ['rules'], message: 'needs at least one host' },
  ],
  [
    'the older kind custom with an empty rule list',
    { kind: 'custom', rules: [] },
    { path: ['rules'], message: 'needs at least one host' },
  ],
  [
    'an oauth secret without hosts',
    {
      kind: 'oauth',
      oauth: { tokenUrl: 'https://auth.example.com/oauth/token', clientId: 'fake-client' },
    },
    { path: ['rules'], message: 'needs at least one host' },
  ],
  [
    'an oauth secret without its token endpoint',
    { kind: 'oauth', rules: [{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }] },
    { path: ['oauth'], message: 'needs a token URL and a client id' },
  ],
] as const)('it rejects %s and names the field', async (_, binding, issue) => {
  const ctx = await setupTest();

  const input = { name: 'api', value: 'fake-value-1', ...binding };
  const added = ctx.uncheckedClient.secrets.add(input);

  await expect(added).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: expect.toPartiallyContain(issue) },
  });
});

test('it sends nothing to the token endpoint for a refused oauth secret', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const added = ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await expect(added).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: expect.toPartiallyContain({ path: ['rules'] }) },
  });

  const listed = await ctx.client.secrets.list();

  expect(tokens.requests).toStrictEqual([]);
  expect(listed).toStrictEqual([]);
});

test('it keeps the grant through a new refresh token for the same endpoint', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const config = buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' });

  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });
  tokens.issue('fake-refresh-new', { access_token: 'fake-access-2', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.grants.add({ name: 'dev', secret: 'codex' });

  const rotated = await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-new',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
    replace: true,
  });

  expect(rotated.droppedGrants).toBe(0);

  expect(tokens.requests.map((request) => request.refreshToken)).toStrictEqual([
    'fake-refresh-0',
    'fake-refresh-new',
  ]);
});

test.each([
  ['token URL', { tokenUrl: 'https://auth.example.org/oauth/token' }],
  ['client', { clientId: 'fake-other' }],
  ['token format', { tokenFormat: 'json' }],
] as const)('it refuses another %s without a rebind', async (_, override) => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const config = buildMockOAuthConfig({
    tokenUrl: 'https://auth.example.com/oauth/token',
    clientId: 'fake-client',
    tokenFormat: 'form',
  });

  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
  });

  await expect(
    ctx.client.secrets.add({
      name: 'codex',
      kind: 'oauth',
      value: 'fake-refresh-0',
      rules: [buildMockBrokerRule({ host: 'api.example.com' })],
      oauth: { ...config, ...override },
      replace: true,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('it takes another client and drops the grants on a rebind', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const config = buildMockOAuthConfig({
    tokenUrl: 'https://auth.example.com/oauth/token',
    clientId: 'fake-client',
  });

  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-2', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.grants.add({ name: 'dev', secret: 'codex' });

  const rebound = await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: { ...config, clientId: 'fake-other' },
    replace: true,
    rebind: true,
  });

  expect(rebound.droppedGrants).toBe(1);
  expect(rebound.oauth?.clientId).toBe('fake-other');
});

test('it refreshes on request with the rotated token and answers after it', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  tokens.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    expires_in: 3600,
  });

  tokens.issue('fake-refresh-1', {
    access_token: 'fake-access-2',
    refresh_token: 'fake-refresh-2',
    expires_in: 3600,
  });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const refreshed = await ctx.client.secrets.refresh({ name: 'codex' });
  const secret = await readSecret(ctx.db, 'codex');

  invariant(secret);

  const text = await readFile(join(ctx.dataDir, 'secrets', secret.valueFile), 'utf8');

  const stored: unknown = JSON.parse(text);

  expect(refreshed.oauth?.status).toBe('ready');

  expect(tokens.requests.map((request) => request.refreshToken)).toStrictEqual([
    'fake-refresh-0',
    'fake-refresh-1',
  ]);

  expect(stored).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the OAuth state file's version field
    v: 1,
    refreshToken: 'fake-refresh-2',
    accessToken: 'fake-access-2',
    idToken: null,
    expiresAt: expect.any(Number),
    refreshedAt: expect.any(Number),
    status: 'ready',
    error: null,
  });
});

test('it answers a forced refresh of a dead refresh token as needing a new sign-in', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  network.use(
    http.post('https://auth.example.com/oauth/token', () => HttpResponse.json({}, { status: 401 })),
  );

  const dead = await ctx.client.secrets.refresh({ name: 'codex' });

  expect(dead.oauth?.status).toBe('needs_login');
  expect(dead.oauth?.error).toBe('HTTP 401');
});

test('it lists a preset secret with its preset’s variables', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_x' });

  const listed = await ctx.client.secrets.list();

  expect(listed[0]?.env).toStrictEqual(['GH_TOKEN', 'GITHUB_TOKEN']);
});

test('it lists a custom secret with no variables', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule()],
  });

  const listed = await ctx.client.secrets.list();

  expect(listed[0]?.env).toStrictEqual([]);
});

test('it refuses a refresh of a secret that is not oauth', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_x' });

  await expect(ctx.client.secrets.refresh({ name: 'gh' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'secret gh is not an oauth or github-app secret',
  });
});

test('it refuses a refresh of a secret that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.secrets.refresh({ name: 'nothing' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'secret', name: 'nothing' },
  });
});

test('it holds a replace behind a refresh under way, which never overwrites it', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  const config = buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' });

  tokens.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
  });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
  });

  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  network.use(
    http.post(
      'https://auth.example.com/oauth/token',
      async () => {
        reached.resolve();

        await gate.promise;
      },
      { once: true },
    ),
  );

  tokens.issue('fake-refresh-1', {
    access_token: 'fake-access-2',
    refresh_token: 'fake-refresh-2',
  });

  tokens.issue('fake-refresh-replacement', {
    access_token: 'fake-access-3',
    refresh_token: 'fake-refresh-3',
  });

  const refreshing = ctx.client.secrets.refresh({ name: 'codex' });

  await reached.promise;

  const replacing = ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-replacement',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: config,
    replace: true,
  });

  gate.resolve();

  await Promise.all([refreshing, replacing]);

  const secret = await readSecret(ctx.db, 'codex');

  invariant(secret);

  const text = await readFile(join(ctx.dataDir, 'secrets', secret.valueFile), 'utf8');

  const stored: unknown = JSON.parse(text);

  expect(tokens.requests.map((request) => request.refreshToken)).toStrictEqual([
    'fake-refresh-0',
    'fake-refresh-1',
    'fake-refresh-replacement',
  ]);

  expect(stored).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the OAuth state file's version field
    v: 1,
    refreshToken: 'fake-refresh-3',
    accessToken: 'fake-access-3',
    idToken: null,
    expiresAt: null,
    refreshedAt: expect.any(Number),
    status: 'ready',
    error: null,
  });
});

test('it holds a delete behind a refresh under way, then removes the secret', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const seen: { row: SecretRecord | undefined } = { row: undefined };

  network.use(
    http.post(
      'https://auth.example.com/oauth/token',
      async () => {
        reached.resolve();

        await gate.promise;

        seen.row = await readSecret(ctx.db, 'codex');
      },
      { once: true },
    ),
  );

  tokens.issue('fake-refresh-0', {
    access_token: 'fake-access-2',
    refresh_token: 'fake-refresh-2',
  });

  const refreshing = ctx.client.secrets.refresh({ name: 'codex' });

  await reached.promise;

  const deleting = ctx.client.secrets.remove({ name: 'codex' });

  gate.resolve();

  await expect(refreshing).rejects.toMatchObject({ code: 'NOT_FOUND' });

  await deleting;

  const gone = await readSecret(ctx.db, 'codex');

  expect(seen.row?.name).toBe('codex');
  expect(gone).toBeUndefined();
});

test('it answers not found for a secret deleted outside the lock during its refresh', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  network.use(
    http.post(
      'https://auth.example.com/oauth/token',
      async () => {
        reached.resolve();

        await gate.promise;
      },
      { once: true },
    ),
  );

  tokens.issue('fake-refresh-0', { access_token: 'fake-access-2' });

  const refreshing = ctx.client.secrets.refresh({ name: 'codex' });

  await reached.promise;
  await removeSecret(ctx.db, 'codex');

  gate.resolve();

  await expect(refreshing).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'secret', name: 'codex' },
  });
});

test('it shows an oauth secret whose value file is gone as needing a new sign-in', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const secret = await readSecret(ctx.db, 'codex');

  invariant(secret);

  await rm(join(ctx.dataDir, 'secrets', secret.valueFile));

  const listed = await ctx.client.secrets.list();

  expect(listed[0]?.oauth?.status).toBe('needs_login');
  expect(listed[0]?.oauth?.error).toBe('value file missing or unreadable');
});

test('it refreshes a pending secret when the broker starts', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);

  network.use(
    http.post('https://auth.example.com/oauth/token', () => HttpResponse.error(), { once: true }),
  );

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  const started = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    reach: ctx.reach,
    resolveUpstream: resolvePublicUpstream,
  });

  ctx.stack.defer(() => started.stop());
  started.startRefreshes();

  const sent = await waitFor(() => {
    const [request] = tokens.requests;

    invariant(request);

    return request.refreshToken;
  });

  expect(sent).toBe('fake-refresh-0');
});

test('it keeps the generation and the grants through a rotation that reorders the hosts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const ruleA = buildMockBrokerRule({ host: 'a.example.com' });
  const ruleB = buildMockBrokerRule({ host: 'b.example.com' });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules: [ruleA, ruleB] });
  await ctx.client.grants.add({ name: 'dev', secret: 'api' });

  const before = await readSecret(ctx.db, 'api');

  invariant(before);

  const rotated = await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v2',
    rules: [ruleB, ruleA],
    replace: true,
  });

  const after = await readSecret(ctx.db, 'api');

  invariant(after);

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const isGranted = await ctx.impd.broker.isGranted(dev.id, 'b.example.com');
  const value = await readFile(join(ctx.dataDir, 'secrets', after.valueFile), 'utf8');
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(rotated.droppedGrants).toBe(0);
  expect(after.generation).toBe(before.generation);
  expect(value).toBe('v2');
  expect(files).toStrictEqual([after.valueFile]);
  expect(isGranted).toBeTrue();
});

test('it refuses a changed binding without rebind and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const rules = [
    buildMockBrokerRule({ host: 'a.example.com' }),
    buildMockBrokerRule({ host: 'b.example.com' }),
  ];

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules });
  await ctx.client.grants.add({ name: 'dev', secret: 'api' });

  const before = await readSecret(ctx.db, 'api');

  const refused = ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v2',
    rules: [buildMockBrokerRule({ host: 'c.example.com' })],
    replace: true,
  });

  await expect(refused).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'secret', name: 'api', reason: 'binding_changed' },
  });

  invariant(before);

  const after = await readSecret(ctx.db, 'api');
  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const grants = await ctx.client.grants.listNames({ name: 'dev' });

  expect(after).toStrictEqual(before);
  expect(files).toStrictEqual([before.valueFile]);
  expect(grants).toStrictEqual(['api']);
});

test('it takes an upstream written another way as the same binding', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://172.17.0.1:18081' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'api' });

  const rotated = await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v2',
    rules: [
      buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://172.17.0.1:18081/' }),
    ],
    replace: true,
  });

  expect(rotated.droppedGrants).toBe(0);

  expect(rotated.rules).toStrictEqual([
    {
      host: 'svc.imp.internal',
      header: 'authorization',
      scheme: 'bearer',
      upstream: 'http://172.17.0.1:18081',
    },
  ]);
});

test('it refuses another upstream without rebind', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://172.17.0.1:18081' })],
  });

  await expect(
    ctx.client.secrets.add({
      name: 'api',
      kind: 'custom',
      value: 'v2',
      rules: [
        buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://172.17.0.1:18082' }),
      ],
      replace: true,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT', data: { reason: 'binding_changed' } });
});

test('it refuses dropping the upstream without rebind', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://172.17.0.1:18081' })],
  });

  await expect(
    ctx.client.secrets.add({
      name: 'api',
      kind: 'custom',
      value: 'v2',
      rules: [buildMockBrokerRule({ host: 'svc.imp.internal' })],
      replace: true,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT', data: { reason: 'binding_changed' } });
});

test('it moves the upstream and drops the grant on a rebind', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://172.17.0.1:18081' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'api' });

  const rebound = await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v2',
    rules: [
      buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'https://other.example.com' }),
    ],
    replace: true,
    rebind: true,
  });

  expect(rebound.droppedGrants).toBe(1);

  expect(rebound.rules).toStrictEqual([
    {
      host: 'svc.imp.internal',
      header: 'authorization',
      scheme: 'bearer',
      upstream: 'https://other.example.com',
    },
  ]);
});

test('it takes a new generation and drops every grant of the secret on a rebind', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'dev-2' });

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'a.example.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'api' });
  await ctx.client.grants.add({ name: 'dev-2', secret: 'api' });

  const before = await readSecret(ctx.db, 'api');

  invariant(before);

  const rebound = await ctx.client.secrets.add({
    name: 'api',
    kind: 'github',
    value: 'v2',
    replace: true,
    rebind: true,
  });

  const after = await readSecret(ctx.db, 'api');

  invariant(after);

  const rows = await ctx.db.selectFrom('grants').selectAll().execute();
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(rebound.droppedGrants).toBe(2);
  expect(rebound.imps).toStrictEqual([]);
  expect(rows).toStrictEqual([]);
  expect(after.generation).not.toBe(before.generation);
  expect(files).toStrictEqual([after.valueFile]);
});

test('it gives no credential for a grant of another generation', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'a.example.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'api' });

  await seedGrantGeneration(ctx, 'other');

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const isGranted = await ctx.impd.broker.isGranted(dev.id, 'a.example.com');
  const grants = await ctx.client.grants.listNames({ name: 'dev' });

  expect(isGranted).toBeFalse();
  expect(grants).toStrictEqual([]);
});

test('it leaves one file, the row’s, after two rotations at once', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v0', rules });

  await Promise.allSettled([
    ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules, replace: true }),
    ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v2', rules, replace: true }),
  ]);

  const secret = await readSecret(ctx.db, 'api');

  invariant(secret);

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const value = await readFile(join(ctx.dataDir, 'secrets', secret.valueFile), 'utf8');

  expect(files).toStrictEqual([secret.valueFile]);
  expect(value).toBeOneOf(['v1', 'v2']);
});

test('it leaves only the files rows name after a rotation and a delete at once', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v0', rules });

  await Promise.allSettled([
    ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules, replace: true }),
    ctx.client.secrets.remove({ name: 'api' }),
  ]);

  const named = await ctx.db.selectFrom('secrets').select('value_file').execute();
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(files).toStrictEqual(named.map((row) => row.value_file));
});

test('it leaves only the files rows name after a delete and a create at once', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v0', rules });

  await Promise.allSettled([
    ctx.client.secrets.remove({ name: 'api' }),
    ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules }),
  ]);

  const named = await ctx.db.selectFrom('secrets').select('value_file').execute();
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(files).toStrictEqual(named.map((row) => row.value_file));
});

test('it removes its new file and keeps the old value when a replace fails to commit', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules });

  const before = await readSecret(ctx.db, 'api');

  invariant(before);

  await runSql(
    ctx.db,
    `CREATE TRIGGER fail_update BEFORE UPDATE ON secrets
    BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
  );

  const replaced = ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'v2',
    rules,
    replace: true,
  });

  await expect(replaced).rejects.toSatisfy(
    (thrown: unknown) => thrown instanceof Error && !String(thrown).includes('v2'),
  );

  const after = await readSecret(ctx.db, 'api');
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(after).toStrictEqual(before);
  expect(files).toStrictEqual([before.valueFile]);
});

test('it keeps aside a new file whose row never came, on the next start', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules });

  const before = await readSecret(ctx.db, 'api');

  invariant(before);
  createSecretFiles(ctx.dataDir).write(buildValueFile('api'), 'v2');

  await writeFile(join(ctx.dataDir, 'secrets', '.api.half-written'), 'v');

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.tickers.timer,
    reach: ctx.reach,
    resolveUpstream: resolvePublicUpstream,
  });

  ctx.stack.defer(() => restarted.stop());

  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(files).toIncludeSameMembers(['.orphaned', before.valueFile]);
});

test('it removes the old file of a committed replace, on the next start', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules });

  const next = buildValueFile('api');

  createSecretFiles(ctx.dataDir).write(next, 'v3');

  await upsertSecret(ctx.db, { name: 'api', kind: 'static', rules, valueFile: next }, false);

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.tickers.timer,
    reach: ctx.reach,
    resolveUpstream: resolvePublicUpstream,
  });

  ctx.stack.defer(() => restarted.stop());

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const value = await readFile(join(ctx.dataDir, 'secrets', next), 'utf8');

  expect(files).toStrictEqual([next]);
  expect(value).toBe('v3');
});

test('it logs an old file a replace could not remove, and serves the new value', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules });

  const before = await readSecret(ctx.db, 'api');

  invariant(before);

  // a directory where the old file was: its removal after the commit fails
  const oldFile = join(ctx.dataDir, 'secrets', before.valueFile);

  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v2', rules, replace: true });

  const after = await readSecret(ctx.db, 'api');

  invariant(after);

  const value = await readFile(join(ctx.dataDir, 'secrets', after.valueFile), 'utf8');
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(value).toBe('v2');
  expect(files).toIncludeSameMembers([before.valueFile, after.valueFile]);

  expect(ctx.logs).toContainEqual(
    expect.toStartWith('WARNING impd.broker could not remove an old secret value file: '),
  );
});

test('it removes on the next start the old file a replace could not, not keeping it aside', async () => {
  const ctx = await setupTest();

  const rules = [buildMockBrokerRule({ host: 'a.example.com' })];

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v1', rules });

  const before = await readSecret(ctx.db, 'api');

  invariant(before);

  // a directory where the old file was: its removal after the commit fails
  const oldFile = join(ctx.dataDir, 'secrets', before.valueFile);

  await rm(oldFile);
  await mkdir(oldFile);
  await writeFile(join(oldFile, 'held'), 'x');

  await ctx.client.secrets.add({ name: 'api', kind: 'custom', value: 'v2', rules, replace: true });

  await rm(oldFile, { recursive: true });
  await writeFile(oldFile, 'v1');

  const restarted = await createBroker({
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    now: Date.now,
    ...createStubGuestNetwork().deps,
    config: ctx.config,
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    timer: ctx.tickers.timer,
    reach: ctx.reach,
    resolveUpstream: resolvePublicUpstream,
  });

  ctx.stack.defer(() => restarted.stop());

  const after = await readSecret(ctx.db, 'api');

  invariant(after);

  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(files).toStrictEqual([after.valueFile]);
});

test('it refuses a secret that asks for identity while impd has no issuer, and stores nothing', async () => {
  const ctx = await setupTest();
  const withoutIssuer = await startTestImpd(ctx.stack);

  const refused = withoutIssuer.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await expect(refused).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.stringContaining('IMP_IDENTITY_ISSUER'),
  });

  const listed = await withoutIssuer.client.secrets.list();

  expect(listed).toStrictEqual([]);
});

test('it stores a secret without identity while impd has no issuer', async () => {
  const ctx = await setupTest();
  const withoutIssuer = await startTestImpd(ctx.stack);

  const added = await withoutIssuer.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal' })],
  });

  expect(added.rules[0]).not.toHaveProperty('identity');
});

test('it stores a static secret with identity and lists the rule with it', async () => {
  const ctx = await setupTest();

  const added = await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  expect(added.rules).toStrictEqual([
    { host: 'tasks.imp.internal', header: 'authorization', scheme: 'bearer', identity: true },
  ]);
});

test('it stores an oauth secret with identity', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/token');

  network.use(tokens.handler);
  tokens.issue('refresh', { access_token: 'fake-access', expires_in: 3600 });

  const added = await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'oauth',
    value: 'refresh',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
    oauth: { tokenUrl: 'https://auth.example.com/token', clientId: 'c', tokenFormat: 'form' },
  });

  expect(added.rules[0]?.identity).toBeTrue();
});

test('it refuses to turn identity on with a replace that keeps the grants', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal' })],
  });

  await expect(
    ctx.client.secrets.add({
      name: 'tasks',
      kind: 'static',
      value: 'v2',
      rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
      replace: true,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT', data: { reason: 'binding_changed' } });
});

test('it refuses to turn identity off with a replace that keeps the grants', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await expect(
    ctx.client.secrets.add({
      name: 'tasks',
      kind: 'static',
      value: 'v2',
      rules: [buildMockBrokerRule({ host: 'tasks.imp.internal' })],
      replace: true,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT', data: { reason: 'binding_changed' } });
});

test('it turns identity on with a rebind, which drops the grants of the imps that held it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  const rebound = await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v2',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
    replace: true,
    rebind: true,
  });

  expect(rebound.droppedGrants).toBe(1);

  const grants = await ctx.client.grants.listNames({ name: 'dev' });

  expect(grants).toStrictEqual([]);
});

test('it keeps the grants on a replace that leaves identity as it was', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  const rotated = await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'v2',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
    replace: true,
  });

  expect(rotated.droppedGrants).toBe(0);
});

test('it refuses a rule whose header is imp-identity', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.client.secrets.add({
      name: 'tasks',
      kind: 'static',
      value: 'v1',
      rules: [{ host: 'tasks.imp.internal', header: 'imp-identity', scheme: 'raw' }],
    }),
  ).rejects.toThrow();
});

test('#addSecret refuses a caller whose token row is gone, and leaves no secret or value file', async () => {
  const ctx = await setupTest();

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const adding = ctx.impd.broker.addSecret(
    { name: 'gh', kind: 'github', value: 'sk-synthetic-1' },
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(adding).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(stored).toBeUndefined();
  expect(files).toStrictEqual([]);
});

test('#addSecret writes no value file until the caller check has passed', async () => {
  const ctx = await setupTest();

  const seen: string[][] = [];

  const adding = ctx.impd.broker.addSecret(
    { name: 'gh', kind: 'github', value: 'sk-synthetic-1' },
    async () => {
      const listed = await readdir(join(ctx.dataDir, 'secrets'));

      seen.push(listed);
      throw buildCredentialGoneError();
    },
  );

  await expect(adding).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(seen).toStrictEqual([[]]);
});

test('#addSecret reads the caller first in the transaction that writes the secret', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.impd.broker.addSecret(
    { name: 'gh', kind: 'github', value: 'sk-synthetic-1' },
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('secrets').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#addSecret refuses a replacement whose credential is gone, and keeps the old row and value file', async () => {
  const ctx = await setupTest();

  await ctx.impd.broker.addSecret({ name: 'gh', kind: 'github', value: 'sk-synthetic-1' });

  const before = await readSecret(ctx.db, 'gh');

  invariant(before);

  const replacing = ctx.impd.broker.addSecret(
    { name: 'gh', kind: 'github', value: 'sk-synthetic-2', replace: true },
    () => Promise.reject(buildCredentialGoneError()),
  );

  await expect(replacing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const after = await readSecret(ctx.db, 'gh');
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(after).toStrictEqual(before);
  expect(files).toStrictEqual([before.valueFile]);
});

test('#refreshSecret refuses a caller whose credential went while it waited for the secret’s lock, and sends no refresh', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const sentBefore = tokens.requests.length;
  const stub = buildStubLiveGuard();

  // the first call is the check before the reads; the one under the secret's lock finds it gone
  const guard: LiveGuard = (queries) =>
    stub.inTransaction.length === 0
      ? stub.guard(queries)
      : Promise.reject(buildCredentialGoneError());

  const refreshing = ctx.impd.broker.refreshSecret('codex', guard);

  await expect(refreshing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(tokens.requests).toHaveLength(sentBefore);
});

test('it refuses a github-app secret whose test mint fails, with GitHub’s status and message, and writes nothing', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(join(ctx.dataDir, 'store'));

  const fake = buildFakeInstallationTokens([
    {
      kind: 'failed',
      status: 422,
      message: 'actions is not granted',
      error: 'HTTP 422 from GitHub',
    },
  ]);

  const store = createSecretStore({
    db: ctx.db,
    files,
    refresher: createOAuthRefresher({
      fetch: createSendWithCA(fetch),
      now: Date.now,
      db: ctx.db,
      files,
      resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
    }),
    tokens: fake.tokens,
    applyGrants: () => Promise.resolve(),
    isIdentityOn: false,
    now: Date.now,
  });

  const refusal: unknown = await store
    .addSecret({
      name: 'app',
      kind: 'github-app',
      value: buildMockGithubAppKey().privateKeyPem,
      githubApp: { clientId: 'Iv1.fakeclient' },
    })
    .catch((error: unknown) => error);

  const stored = await readSecret(ctx.db, 'app');
  const written = await readdir(join(ctx.dataDir, 'store', 'secrets'));

  expect(refusal).toMatchObject({
    code: 'MINT_FAILED',
    data: { status: 422, message: 'actions is not granted' },
  });

  expect(stored).toBeUndefined();
  expect(written).toStrictEqual([]);
});

test('it answers a test mint that GitHub failed with a 5xx without a status', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(join(ctx.dataDir, 'store'));

  const fake = buildFakeInstallationTokens([
    { kind: 'failed', status: 503, message: 'unavailable', error: 'HTTP 503 from GitHub' },
  ]);

  const store = createSecretStore({
    db: ctx.db,
    files,
    refresher: createOAuthRefresher({
      fetch: createSendWithCA(fetch),
      now: Date.now,
      db: ctx.db,
      files,
      resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
    }),
    tokens: fake.tokens,
    applyGrants: () => Promise.resolve(),
    isIdentityOn: false,
    now: Date.now,
  });

  const refusal: unknown = await store
    .addSecret({
      name: 'app',
      kind: 'github-app',
      value: buildMockGithubAppKey().privateKeyPem,
      githubApp: { clientId: 'Iv1.fakeclient' },
    })
    .catch((error: unknown) => error);

  expect(refusal).toMatchObject({
    code: 'MINT_FAILED',
    data: { status: null, message: 'unavailable' },
  });
});

test('it drops the cached tokens of a github-app secret when it is replaced and when it is deleted', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(join(ctx.dataDir, 'store'));
  const fake = buildFakeInstallationTokens([{ kind: 'token', value: 'ghs_one', expiresAt: 1 }]);

  const store = createSecretStore({
    db: ctx.db,
    files,
    refresher: createOAuthRefresher({
      fetch: createSendWithCA(fetch),
      now: Date.now,
      db: ctx.db,
      files,
      resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
    }),
    tokens: fake.tokens,
    applyGrants: () => Promise.resolve(),
    isIdentityOn: false,
    now: Date.now,
  });

  const input = {
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  } as const;

  await store.addSecret(input);
  await store.addSecret({ ...input, replace: true });
  await store.removeSecret('app');

  expect(fake.droppedSecrets).toStrictEqual(['app', 'app']);
});

test('it records the outcome of a refresh of a github-app secret', async () => {
  const ctx = await setupTest();

  const files = createSecretFiles(join(ctx.dataDir, 'store'));

  const fake = buildFakeInstallationTokens([
    { kind: 'token', value: 'ghs_one', expiresAt: 1 },
    { kind: 'failed', status: 404, message: 'Not Found', error: 'HTTP 404 from GitHub' },
  ]);

  const store = createSecretStore({
    db: ctx.db,
    files,
    refresher: createOAuthRefresher({
      fetch: createSendWithCA(fetch),
      now: Date.now,
      db: ctx.db,
      files,
      resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
    }),
    tokens: fake.tokens,
    applyGrants: () => Promise.resolve(),
    isIdentityOn: false,
    now: Date.now,
  });

  await store.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  await store.refreshSecret('app');

  expect(fake.records).toMatchObject([{ secret: 'app', outcome: { kind: 'ready' } }]);
});
