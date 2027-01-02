import { expect, onTestFinished, test } from 'bun:test';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { SECRET_PRESETS } from '@impz/api';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { buildMockOAuthConfig } from '@impz/api/test-utils/build-mock-oauth-config';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildStubTickerTimer } from '@impz/testing/stand-in/platform/build-stub-ticker-timer';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeGitHub } from '@zgeoff/testing/github';
import { claimFreePorts } from '@zgeoff/testing/process';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { parsePrefix64 } from '../../core/drivers/network/derive-guest-ip6';
import { readImpByName } from '../../core/rows/list-imps';
import { listColdBoots } from '../../core/state/list-cold-boots';
import type { ImpID } from '../../core/tables/types';
import { createImpdBroker } from '../../impd/create-impd-broker';
import { createSendWithCA } from '../../platform/http/send-with-ca';
import { createReachPolicy } from '../../services/network-policy/create-reach-policy';
import { buildValueFile } from '../../services/secrets-and-grants/secrets/secret-files';
import { buildMockSlotLease } from '../../test-utils/core/build-mock-slot-lease';
import { createStubGuestNetwork } from '../../test-utils/core/create-stub-guest-network';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildMockGuestLink } from '../../test-utils/drivers/build-mock-guest-link';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/features/create-move-hosts';
import { createTestBrokerCore } from '../../test-utils/features/create-test-broker-core';
import { listInstalledCertificates } from '../../test-utils/features/list-installed-certificates';
import { startStubBrokerGuestSocket } from '../../test-utils/features/start-stub-broker-guest-socket';
import { startStubBrokerReplyTarget } from '../../test-utils/features/start-stub-broker-reply-target';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { seedSecretEnv } from '../../test-utils/platform/seed-secret-env';
import { buildMockGithubAppKey } from '../../test-utils/services/build-mock-github-app-key';
import { buildStubHostRoutes } from '../../test-utils/services/build-stub-host-routes';
import { createStubBrokerTokenEndpoint } from '../../test-utils/services/create-stub-broker-token-endpoint';
import { createTestSecrets } from '../../test-utils/services/create-test-secrets';
import { readStoredSecret } from '../../test-utils/services/read-stored-secret';
import { revokeGrant } from '../../test-utils/services/revoke-grant';
import { seedGrant } from '../../test-utils/services/seed-grant';
import type { GrantHost } from '../../test-utils/services/types';
import { buildStubDial } from '../../test-utils/vm/build-stub-dial';
import { loadOrCreateBrokerCa } from './tls/broker-ca';
import { resolvePublicUpstream } from './tls/resolve-public-upstream';

async function setupTest(
  wrapDatabase?: NonNullable<Parameters<typeof startTestImpd>[1]>['wrapDatabase'],
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const installs: string[] = [];

  const unreachable = new Set<string>();

  const harness = await startTestImpd(stack, {
    env: { IMP_SUBNET: '127.0.0.0/16' },
    ...(wrapDatabase !== undefined && { wrapDatabase }),

    installBundle: (vsockPath) => {
      installs.push(vsockPath);

      return unreachable.has(vsockPath)
        ? Promise.reject(new Error('ENOENT: no such file or directory'))
        : Promise.resolve();
    },
  });

  const github = createFakeGitHub();

  network.use(...github.handlers);

  const createScopedApp = async () => {
    const app = github.apps.seed({ clientID: 'Iv1.fakeclient' });

    await harness.createTestImage('base');

    await createReadyImp(harness.client, { name: 'dev' });

    await harness.client.secrets.add({
      name: 'app',
      kind: 'github-app',
      value: app.privateKey,
      githubApp: { clientID: app.clientID },
    });

    await harness.client.secrets.add({
      name: 'gh',
      kind: 'github',
      value: 'ghp_SECRETVALUE0123456789',
    });

    return app;
  };

  const brokerCore = await createTestBrokerCore(harness.db);

  return Object.assign(harness, {
    stack,
    installs,
    unreachable,
    github,
    createScopedApp,

    // the authority of impd's own broker, which the guests of the test trust
    brokerCA: await loadOrCreateBrokerCa(join(harness.dataDir, 'broker', 'ca'), Date.now),
    brokerTables: brokerCore.storage,
    brokerImps: { ...brokerCore.imps, followImps: () => () => {} },
  });
}

test('it stores a secret value in an owner-only file the row names', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  const secret = await readStoredSecret(ctx.db, 'gh');

  invariant(secret);

  const path = join(ctx.dataDir, 'secrets', secret.valueFile);

  const value = await readFile(path, 'utf8');
  const stats = await stat(path);

  expect(value).toBe('ghp_SECRETVALUE0123456789');
  expect(stats.mode & 0o777).toBe(0o600);
});

test('it answers an added secret with its hosts and no value', async () => {
  const ctx = await setupTest();

  const added: unknown = await ctx.client.secrets.add({
    name: 'gh',
    preset: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  expect(added).toStrictEqual({
    name: 'gh',
    kind: 'static',
    rules: [
      { host: 'github.com', header: 'authorization', scheme: 'basic', user: 'x-access-token' },
      { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
      { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
    ],
    env: ['GH_TOKEN', 'GITHUB_TOKEN'],
    imps: [],
    createdAt: expect.any(Date),
    generation: expect.any(String),
    droppedGrants: 0,
  });
});

test('it never shows a granted value through the API', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const everything = JSON.stringify([
    await ctx.client.secrets.list(),
    await ctx.client.grants.listNames({ name: 'dev' }),
    await ctx.client.imps.list(),
    await ctx.client.imps.get({ name: 'dev' }),
    await ctx.client.system.info(),
  ]);

  expect(everything).not.toInclude('ghp_SECRETVALUE0123456789');
});

test('it lists a secret with the imps it is granted to', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const secrets: unknown = await ctx.client.secrets.list();

  expect(secrets).toStrictEqual([
    {
      name: 'gh',
      kind: 'static',
      rules: [
        { host: 'github.com', header: 'authorization', scheme: 'basic', user: 'x-access-token' },
        { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
        { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
      ],
      env: ['GH_TOKEN', 'GITHUB_TOKEN'],
      imps: ['dev'],
      createdAt: expect.any(Date),
      generation: expect.any(String),
    },
  ]);
});

test.each([['../etc'], ['a/b'], ['.hidden'], ['Upper'], ['']])(
  'it rejects the secret name %p before it reaches the disk',
  async (name) => {
    const ctx = await setupTest();

    await expect(
      ctx.client.secrets.add({ name, kind: 'github', value: 'ghp_SECRETVALUE0123456789' }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      data: { issues: expect.toPartiallyContain({ path: ['name'] }) },
    });
  },
);

test('it rejects a value that could split a header', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'a\r\nx-evil: 1' }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: expect.toPartiallyContain({ path: ['value'] }) },
  });
});

test('it rejects a static secret with an empty rule list', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.client.secrets.add({
      name: 'api',
      kind: 'static',
      value: 'ghp_SECRETVALUE0123456789',
      rules: [],
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: expect.toPartiallyContain({ path: ['rules'] }) },
  });
});

test('it refuses a taken name without replace and keeps the stored value', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  const taken = ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'other' });

  await expect(taken).rejects.toMatchObject({ code: 'CONFLICT' });

  const secret = await readStoredSecret(ctx.db, 'gh');

  invariant(secret);

  const value = await readFile(join(ctx.dataDir, 'secrets', secret.valueFile), 'utf8');

  expect(value).toBe('ghp_SECRETVALUE0123456789');
});

test('it writes a replace to a new file and removes the old one', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'rotated', replace: true });

  const secret = await readStoredSecret(ctx.db, 'gh');

  invariant(secret);

  const files = await readdir(join(ctx.dataDir, 'secrets'));
  const value = await readFile(join(ctx.dataDir, 'secrets', secret.valueFile), 'utf8');

  expect(files).toStrictEqual([secret.valueFile]);
  expect(value).toBe('rotated');
});

test('it keeps the value out of the error and the log when its write fails', async () => {
  const ctx = await setupTest();

  // a file where the directory goes: the write fails, even as root
  await rm(join(ctx.dataDir, 'secrets'), { recursive: true });
  await writeFile(join(ctx.dataDir, 'secrets'), '');

  const added = ctx.impd.secrets.addSecret({
    name: 'gh',
    kind: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await expect(added).rejects.toSatisfy(
    (thrown: unknown) =>
      thrown instanceof Error &&
      !`${String(thrown)} ${JSON.stringify(thrown)}`.includes('ghp_SECRETVALUE0123456789'),
  );

  expect(ctx.logs.join('\n')).not.toInclude('ghp_SECRETVALUE0123456789');
});

test('it keeps the value out of the API’s error and impd’s log when its write fails', async () => {
  const ctx = await setupTest();

  // a file where the directory goes: the write fails, even as root
  await rm(join(ctx.dataDir, 'secrets'), { recursive: true });
  await writeFile(join(ctx.dataDir, 'secrets'), '');

  const added = ctx.client.secrets.add({
    name: 'gh',
    kind: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await expect(added).rejects.toSatisfy(
    (thrown: unknown) =>
      thrown instanceof Error &&
      !`${String(thrown)} ${JSON.stringify(thrown)}`.includes('ghp_SECRETVALUE0123456789'),
  );

  expect(ctx.logs.join('\n')).not.toInclude('ghp_SECRETVALUE0123456789');
});

test('it logs a failed write in the API’s log without the value', async () => {
  const ctx = await setupTest();

  // a file where the directory goes: the write fails, even as root
  await rm(join(ctx.dataDir, 'secrets'), { recursive: true });
  await writeFile(join(ctx.dataDir, 'secrets'), '');

  const added = ctx.client.secrets.add({
    name: 'gh',
    kind: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await expect(added).rejects.toThrow();

  const logged = ctx.rpcFailures.map((failure) => Bun.inspect(failure));

  expect(logged).toHaveLength(1);
  expect(logged).toSatisfyAll((line: string) => !line.includes('ghp_SECRETVALUE0123456789'));
});

test('it leaves no row behind when the value cannot be written', async () => {
  const ctx = await setupTest();

  // a file where the directory goes: the write fails, even as root
  await rm(join(ctx.dataDir, 'secrets'), { recursive: true });
  await writeFile(join(ctx.dataDir, 'secrets'), '');

  const added = ctx.impd.secrets.addSecret({
    name: 'gh',
    kind: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await expect(added).rejects.toThrow();

  const left = await ctx.client.secrets.list();

  expect(left).toStrictEqual([]);
});

test('it rejects a grant to an imp that does not exist', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await expect(ctx.client.grants.add({ name: 'nope', secret: 'gh' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp' },
  });
});

test('it rejects a grant of a secret that does not exist', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.grants.add({ name: 'dev', secret: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'secret' },
  });
});

test('it rejects a second credential for a host the imp already has one for', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'ghp_SECRETVALUE0123456789',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await expect(ctx.client.grants.add({ name: 'dev', secret: 'gh-api' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'secret gh already gives dev a credential for api.github.com',
  });
});

test('it rejects a revoke of a grant that is not there', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await expect(ctx.client.grants.remove({ name: 'dev', secret: 'gh' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'grant' },
  });
});

test('it refuses a grant if a move marks the imp after target lookup', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest(gate.wrap);

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'fake-value' });

  gate.arm();

  const adding = ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await gate.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  gate.release();

  await expect(adding).rejects.toMatchObject({ code: 'MOVING' });

  const grants = await ctx.client.grants.listNames({ name: 'dev' });

  expect(grants).toStrictEqual([]);
});

test('it copies the grants of the source to a fork', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await ctx.client.secrets.add({
    name: 'claude',
    kind: 'anthropic',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev', secret: 'claude' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const copied = await ctx.client.grants.listNames({ name: 'copy' });

  expect(copied).toStrictEqual(['claude', 'gh']);
});

test('it refuses a grant of a github-app secret without a scope, and names the scope and --repos', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await expect(ctx.client.grants.add({ name: 'dev', secret: 'app' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringMatching(/scope.*--repos/u),
  });

  const names = await ctx.client.grants.listNames({ name: 'dev' });

  expect(names).toStrictEqual([]);
});

test('it refuses a scope on a secret of another kind, naming the scope’s kind and the secret’s', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await expect(
    ctx.client.grants.add({
      name: 'dev',
      secret: 'gh',
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringMatching(/github-app.*static/u),
  });
});

test('it refuses a repo name with its owner, and says to give the owner in owner', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await expect(
    ctx.client.grants.add({
      name: 'dev',
      secret: 'app',
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['acme/widgets'] },
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    data: {
      issues: expect.toPartiallyContain({
        message: expect.stringContaining('give the owner in owner'),
      }),
    },
  });
});

test.each([
  ['an owner with a slash', { kind: 'github-app', owner: 'octo-org/x', repositories: 'all' }],
  ['an owner with a dot', { kind: 'github-app', owner: '..', repositories: 'all' }],
] as const)('it refuses a scope with %s', async (_name, scope) => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await expect(ctx.client.grants.add({ name: 'dev', secret: 'app', scope })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it refuses a scope with a field it does not define', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  const scope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: 'all',
    extra: true,
  } as const;

  await expect(ctx.client.grants.add({ name: 'dev', secret: 'app', scope })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it refuses an empty list of repos', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await expect(
    ctx.client.grants.add({
      name: 'dev',
      secret: 'app',
      scope: { kind: 'github-app', owner: 'octo-org', repositories: [] },
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it stores a grant’s scope, shows it in the details and names in the list, and replaces it when granted again', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets', 'gadgets'] },
  });

  const first = await ctx.client.grants.list({ name: 'dev' });
  const names = await ctx.client.grants.listNames({ name: 'dev' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const second = await ctx.client.grants.list({ name: 'dev' });

  expect(first).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets', 'gadgets'] },
    },
  ]);

  expect(names).toStrictEqual(['app']);

  expect(second).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    },
  ]);
});

test('it keeps the path filter beside the scope', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    filter: { methods: ['GET'] },
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const grants = await ctx.client.grants.list({ name: 'dev' });

  expect(grants).toStrictEqual([
    {
      secret: 'app',
      filter: { methods: ['GET'] },
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
  ]);
});

test('it copies each grant’s scope unchanged to a fork', async () => {
  const ctx = await setupTest();

  await ctx.createScopedApp();

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy' });

  const grants = await ctx.client.grants.list({ name: 'copy' });

  expect(grants).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
  ]);
});

test.each([
  ['the live disk', {}],
  ['a checkpoint', { checkpoint: 'before-update' }],
])('it copies each grant’s filter to a fork of %s', async (_kind, from) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });
  await ctx.client.grants.add({ name: 'dev', secret: 'npm' });
  await ctx.client.checkpoints.create({ name: 'dev', label: 'before-update' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', ...from });

  const copied = await ctx.client.grants.list({ name: 'copy' });

  expect(copied).toStrictEqual([
    { secret: 'gh', filter: { methods: ['GET'] }, scope: null },
    { secret: 'npm', filter: null, scope: null },
  ]);
});

test('it lists each grant with its filter, and null for a grant of the whole host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_SECRETVALUE0123456789' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET', 'HEAD'], paths: ['/repos/*/*/issues', '/user'] },
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'npm' });

  const grants = await ctx.client.grants.list({ name: 'dev' });

  expect(grants).toStrictEqual([
    {
      secret: 'gh',
      filter: { methods: ['GET', 'HEAD'], paths: ['/repos/*/*/issues', '/user'] },
      scope: null,
    },
    { secret: 'npm', filter: null, scope: null },
  ]);
});

test('it lists a filtered grant by name alone, as an older client reads grants', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });

  const names = await ctx.client.grants.listNames({ name: 'dev' });

  expect(names).toStrictEqual(['gh']);
});

test('it keeps a grant’s filter when the grant is made again without one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const grants = await ctx.client.grants.list({ name: 'dev' });

  expect(grants).toStrictEqual([{ secret: 'gh', filter: { methods: ['GET'] }, scope: null }]);
});

test('it replaces a grant’s filter with the one a new grant call gives', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { paths: ['/user'] } });

  const grants = await ctx.client.grants.list({ name: 'dev' });

  expect(grants).toStrictEqual([{ secret: 'gh', filter: { paths: ['/user'] }, scope: null }]);
});

test('it clears a grant’s filter when the grant is made again with a null filter', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'gh',
    kind: 'github',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'] },
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: null });

  const grants = await ctx.client.grants.list({ name: 'dev' });

  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);
});

test('it refuses a grant whose filter names neither methods nor paths', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await expect(
    ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: {} }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('it takes the grants and the value file of a deleted secret along', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await ctx.client.secrets.add({
    name: 'claude',
    kind: 'anthropic',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev', secret: 'claude' });
  await ctx.client.secrets.remove({ name: 'claude' });

  const grants = await ctx.client.grants.listNames({ name: 'dev' });
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(grants).toStrictEqual(['gh']);
  expect(files).toStrictEqual([expect.toStartWith('gh.')]);
});

test('it takes the grants of a destroyed imp along', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.imps.remove({ name: 'dev' });

  const left = await ctx.db.selectFrom('grants').selectAll().execute();

  expect(left).toStrictEqual([]);
});

test('it gives an imp without a grant no broker variables and installs nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toBeNull();
  expect(ctx.installs).toStrictEqual([]);
});

test('it gives a granted imp the broker variables once the CA is in its boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    vmId: imp.vmId,
    env: [
      `HTTPS_PROXY=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      `https_proxy=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      'NO_PROXY=localhost,127.0.0.1,::1',
      'no_proxy=localhost,127.0.0.1,::1',
      'NODE_USE_ENV_PROXY=1',
      'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
      'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
      'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
      'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'GH_TOKEN=imp-broker-placeholder',
      'GITHUB_TOKEN=imp-broker-placeholder',
    ],
  });
});

test('it lists a github-app secret with the outcome of its last mint after a restart', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: {
      clientID: 'Iv1.fakeclient',
      permissions: { contents: 'read' },
    },
  });

  // the App's key was replaced on GitHub, so the stored one no longer signs for it
  ctx.github.apps.update(app.id, { privateKey: buildMockGithubAppKey().privateKeyPem });

  await ctx.client.secrets.refresh({ name: 'app' });

  const restarted = await createTestSecrets(ctx);
  const listed = await restarted.listSecrets(() => true);

  expect(listed).toMatchObject([
    {
      name: 'app',
      githubApp: {
        permissions: { contents: 'read' },
        status: 'failed',
        lastMintAt: expect.any(Date),
        error: 'HTTP 401 from GitHub',
      },
    },
  ]);
});

test('it rewrites at start a github-app secret’s value file that holds an installation token, without the token', async () => {
  const ctx = await setupTest();

  const valueFile = buildValueFile('app');

  await writeFile(
    join(ctx.dataDir, 'secrets', valueFile),
    JSON.stringify({
      // oxlint-disable-next-line id-length -- `v` is the state file's version field
      v: 1,
      refreshToken: 'fake-private-key',
      accessToken: 'ghs_SECRETTOKEN',
      idToken: null,
      expiresAt: Date.now() + 3_600_000,
      refreshedAt: Date.now(),
      status: 'ready',
      error: null,
    }),
  );

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: SECRET_PRESETS.github.rules,
    env: SECRET_PRESETS.github.env,
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile,
  });

  await createTestSecrets(ctx);

  const text = await readFile(join(ctx.dataDir, 'secrets', valueFile), 'utf8');

  expect(text).not.toInclude('ghs_SECRETTOKEN');
  expect(JSON.parse(text)).toMatchObject({ privateKey: 'fake-private-key', status: 'ready' });
});

test('it points a granted imp at the gateway that its lease holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    findLease: () => buildMockSlotLease({ link: { ...buildMockGuestLink(), gateway: '10.0.0.1' } }),
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
    installBundle: () => Promise.resolve(),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const setUp = await broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    vmId: imp.vmId,
    env: [
      `HTTPS_PROXY=http://10.0.0.1:${String(port)}`,
      `https_proxy=http://10.0.0.1:${String(port)}`,
      'NO_PROXY=localhost,127.0.0.1,::1',
      'no_proxy=localhost,127.0.0.1,::1',
      'NODE_USE_ENV_PROXY=1',
      'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
      'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
      'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
      'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'GH_TOKEN=imp-broker-placeholder',
      'GITHUB_TOKEN=imp-broker-placeholder',
    ],
  });
});

test.each([
  [
    { preset: 'github' },
    ['GH_TOKEN=imp-broker-placeholder', 'GITHUB_TOKEN=imp-broker-placeholder'],
  ],
  [{ preset: 'anthropic' }, ['ANTHROPIC_API_KEY=imp-broker-placeholder']],
  [{ preset: 'npm' }, ['NPM_TOKEN=imp-broker-placeholder']],
  [{ kind: 'anthropic' }, ['ANTHROPIC_API_KEY=imp-broker-placeholder']],
  [{ kind: 'npm' }, ['NPM_TOKEN=imp-broker-placeholder']],
] as const)(
  'it gives an imp granted %o its preset’s placeholders',
  async (binding, placeholders) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.secrets.add({ name: 'cred', value: 'fake-value-1', ...binding });
    await ctx.client.grants.add({ name: 'dev', secret: 'cred' });

    const imp = await readImpByName(ctx.db, 'dev');

    invariant(typeof imp?.vmId === 'string');

    const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

    expect(setUp).toStrictEqual({
      vmId: imp.vmId,
      env: [
        `HTTPS_PROXY=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
        `https_proxy=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
        'NO_PROXY=localhost,127.0.0.1,::1',
        'no_proxy=localhost,127.0.0.1,::1',
        'NODE_USE_ENV_PROXY=1',
        'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
        'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
        'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
        'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
        'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
        ...placeholders,
      ],
    });
  },
);

test('it gives an imp granted a static secret the variables the secret names', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'static',
    value: 'fake-value-1',
    rules: [{ host: 'api.example.com', header: 'x-token', scheme: 'raw' }],
    env: ['EXAMPLE_TOKEN'],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'api' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    vmId: imp.vmId,
    env: [
      `HTTPS_PROXY=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      `https_proxy=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      'NO_PROXY=localhost,127.0.0.1,::1',
      'no_proxy=localhost,127.0.0.1,::1',
      'NODE_USE_ENV_PROXY=1',
      'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
      'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
      'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
      'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'EXAMPLE_TOKEN=imp-broker-placeholder',
    ],
  });
});

test('it answers a github-app secret with the github preset’s hosts, its App, permissions and the outcome of its test, and mints no token', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const added: unknown = await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: {
      clientID: 'Iv1.fakeclient',
      permissions: { contents: 'read', pull_requests: 'write' },
    },
  });

  expect(added).toStrictEqual({
    name: 'app',
    kind: 'github-app',
    rules: [
      { host: 'github.com', header: 'authorization', scheme: 'basic', user: 'x-access-token' },
      { host: 'api.github.com', header: 'authorization', scheme: 'bearer' },
      { host: 'uploads.github.com', header: 'authorization', scheme: 'bearer' },
    ],
    env: ['GH_TOKEN', 'GITHUB_TOKEN'],
    imps: [],
    createdAt: expect.any(Date),
    generation: expect.any(String),
    githubApp: {
      clientID: 'Iv1.fakeclient',
      permissions: { contents: 'read', pull_requests: 'write' },
      status: 'ready',
      lastMintAt: expect.any(Date),
      error: null,
    },
    droppedGrants: 0,
  });

  expect(ctx.github.requests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    'GET /app',
  ]);
});

test('it never shows a github-app secret’s key, JWT or token through the API', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_SECRETTOKEN'],
  });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const added = await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const refreshed = await ctx.client.secrets.refresh({ name: 'app' });

  const everything = JSON.stringify([
    added,
    refreshed,
    await ctx.client.secrets.list(),
    await ctx.client.grants.listNames({ name: 'dev' }),
    await ctx.client.imps.list(),
    await ctx.client.imps.get({ name: 'dev' }),
    await ctx.client.system.info(),
    await ctx.client.audit.list({}),
    await ctx.client.audit.refused({}),
    await ctx.client.audit.calls({}),
    await ctx.client.events.snapshot(),
    await ctx.client.events.list({ after: 0, logID: await ctx.db.log.readLogID() }),
  ]);

  const jwts = ctx.github.requests
    .filter((request) => request.path === '/app')
    .map((request) => (request.headers['authorization'] ?? '').replace('Bearer ', ''));

  expect(jwts).toHaveLength(2);
  expect(jwts).toSatisfyAll((jwt: string) => jwt !== '' && !everything.includes(jwt));
  expect(everything).not.toInclude('ghs_SECRETTOKEN');
  expect(everything).not.toInclude(app.privateKey.split('\n')[1] ?? 'missing');
  expect(everything).not.toInclude('PRIVATE KEY');
});

test('it refuses a github-app secret whose test fails with GitHub’s status and message, and stores nothing', async () => {
  const ctx = await setupTest();

  const key = buildMockGithubAppKey();

  ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const refusal: unknown = await ctx.client.secrets
    .add({
      name: 'app',
      kind: 'github-app',
      value: key.privateKeyPem,
      githubApp: {
        clientID: 'Iv1.fakeclient',
        permissions: { actions: 'write' },
      },
    })
    .catch((error: unknown) => error);

  expect(refusal).toMatchObject({
    code: 'MINT_FAILED',
    data: { status: 401, message: 'A JSON web token could not be decoded' },
  });

  expect(JSON.stringify(refusal)).not.toInclude(key.privateKeyPem.split('\n')[1] ?? 'missing');

  const listed = await ctx.client.secrets.list();
  const stored = await readdir(join(ctx.dataDir, 'secrets'));

  expect(listed).toStrictEqual([]);
  expect(stored).toStrictEqual([]);
});

test('it answers a test that gets no status from GitHub with a null status', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.intercept((request, answer) =>
    request.url.endsWith('/app')
      ? Response.json({ message: 'try later' }, { status: 503 })
      : answer(),
  );

  const refusal: unknown = await ctx.client.secrets
    .add({
      name: 'app',
      kind: 'github-app',
      value: app.privateKey,
      githubApp: { clientID: 'Iv1.fakeclient' },
    })
    .catch((error: unknown) => error);

  expect(refusal).toMatchObject({
    code: 'MINT_FAILED',
    data: { status: null, message: 'try later' },
  });
});

test('it leaves a github-app secret as it was when a replace fails its test', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });
  const githubApp = { clientID: 'Iv1.fakeclient' };

  const added = await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp,
  });

  const files = await readdir(join(ctx.dataDir, 'secrets'));

  const refusal: unknown = await ctx.client.secrets
    .add({
      name: 'app',
      kind: 'github-app',
      value: buildMockGithubAppKey().privateKeyPem,
      githubApp,
      replace: true,
    })
    .catch((error: unknown) => error);

  const storedAfter = await readdir(join(ctx.dataDir, 'secrets'));
  const listed = await ctx.client.secrets.list();

  expect(refusal).toMatchObject({ code: 'MINT_FAILED' });
  expect(storedAfter).toStrictEqual(files);

  expect(listed).toMatchObject([
    { name: 'app', generation: added.generation, githubApp: { status: 'ready', error: null } },
  ]);
});

test('it refuses a replace that changes a github-app secret’s permissions without a rebind, and revokes its grants with one', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const add = (permissions: Record<string, 'read' | 'write'>, flags: object = {}) =>
    ctx.client.secrets.add({
      name: 'app',
      kind: 'github-app',
      value: app.privateKey,
      githubApp: { clientID: 'Iv1.fakeclient', permissions },
      ...flags,
    });

  await add({ contents: 'read', issues: 'write' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const reordered = await add({ issues: 'write', contents: 'read' }, { replace: true });

  const refusal: unknown = await add(
    { contents: 'write', issues: 'write' },
    { replace: true },
  ).catch((error: unknown) => error);

  const rebound = await add(
    { contents: 'write', issues: 'write' },
    { replace: true, rebind: true },
  );

  expect(reordered.droppedGrants).toBe(0);

  expect(refusal).toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'secret', name: 'app', reason: 'binding_changed' },
  });

  const granted = await ctx.client.grants.listNames({ name: 'dev' });

  expect(rebound.droppedGrants).toBe(1);
  expect(granted).toStrictEqual([]);
});

test('it records the outcome of a refresh of a github-app secret, with GitHub’s status and never its message', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  // the App's key was replaced on GitHub, and then put back
  ctx.github.apps.update(app.id, { privateKey: buildMockGithubAppKey().privateKeyPem });

  const failed = await ctx.client.secrets.refresh({ name: 'app' });

  ctx.github.apps.update(app.id, { privateKey: app.privateKey });

  const ready = await ctx.client.secrets.refresh({ name: 'app' });

  expect(failed.githubApp).toMatchObject({ status: 'failed', error: 'HTTP 401 from GitHub' });
  expect(JSON.stringify(failed)).not.toInclude('could not be decoded');
  expect(ready.githubApp).toMatchObject({ status: 'ready', error: null });
});

test('it gives an imp granted an oauth secret the variables the secret names', async () => {
  const ctx = await setupTest();

  const tokens = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(tokens.handler);
  tokens.issue('fake-refresh-0', { access_token: 'fake-access-1', expires_in: 3600 });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule()],
    env: ['EXAMPLE_TOKEN'],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'codex' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    vmId: imp.vmId,
    env: [
      `HTTPS_PROXY=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      `https_proxy=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      'NO_PROXY=localhost,127.0.0.1,::1',
      'no_proxy=localhost,127.0.0.1,::1',
      'NODE_USE_ENV_PROXY=1',
      'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
      'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
      'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
      'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'EXAMPLE_TOKEN=imp-broker-placeholder',
    ],
  });
});

test('it sets the placeholders of a granted secret’s stored env list, not its preset’s', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await seedSecretEnv(ctx, 'gh', ['CUSTOM_TOKEN']);

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    vmId: imp.vmId,
    env: [
      `HTTPS_PROXY=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      `https_proxy=http://127.0.0.1:${String(ctx.config.brokerPort)}`,
      'NO_PROXY=localhost,127.0.0.1,::1',
      'no_proxy=localhost,127.0.0.1,::1',
      'NODE_USE_ENV_PROXY=1',
      'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
      'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
      'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
      'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CUSTOM_TOKEN=imp-broker-placeholder',
    ],
  });
});

test('it points an imp in another slot at that slot’s gateway', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'dev-2' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev-2', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev-2');

  invariant(typeof imp?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    vmId: imp.vmId,
    env: [
      `HTTPS_PROXY=http://127.0.0.5:${String(ctx.config.brokerPort)}`,
      `https_proxy=http://127.0.0.5:${String(ctx.config.brokerPort)}`,
      'NO_PROXY=localhost,127.0.0.1,::1',
      'no_proxy=localhost,127.0.0.1,::1',
      'NODE_USE_ENV_PROXY=1',
      'SSL_CERT_FILE=/etc/imp/broker-ca.pem',
      'NODE_EXTRA_CA_CERTS=/etc/imp/broker-ca.pem',
      'GIT_SSL_CAINFO=/etc/imp/broker-ca.pem',
      'REQUESTS_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'CURL_CA_BUNDLE=/etc/imp/broker-ca.pem',
      'GH_TOKEN=imp-broker-placeholder',
      'GITHUB_TOKEN=imp-broker-placeholder',
    ],
  });
});

test('it installs the CA once per boot however many execs ask', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const dial = buildStubDial('reachable');

  await ctx.impd.broker.prepareGuest(imp, dial);
  await ctx.impd.broker.prepareGuest(imp, dial);

  const vsockPath = ctx.fake.findVsockPath(imp.id);

  invariant(vsockPath !== null);

  expect(ctx.installs).toStrictEqual([vsockPath]);
});

test('it gives a new boot whose install fails no broker variables, and logs why', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  const vsockPath = ctx.fake.findVsockPath(imp.id);

  invariant(vsockPath !== null);

  ctx.unreachable.add(vsockPath);

  const setUp = await ctx.impd.broker.prepareGuest(
    { ...imp, vmId: `${imp.vmId}-next` },
    buildStubDial('gone'),
  );

  expect(setUp).toStrictEqual({
    kind: 'refused',
    code: 'BROKER_NOT_READY',
    message:
      "this imp's certificate could not be installed: ENOENT: no such file or directory; run the command again",
  });

  expect(ctx.logs).toContainEqual(
    expect.toStartWith(
      'WARNING impd.imps imp=dev broker CA not installed, so programs get no broker variables until it is: ENOENT',
    ),
  );
});

test("it installs this host's certificate at a granted imp's first start", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.imps.start({ name: 'dev' });

  const certificates = await listInstalledCertificates(ctx.db);

  expect({ installs: ctx.installs.length, certificates }).toStrictEqual({
    installs: 1,
    certificates: [
      {
        impID: toTagged<ImpID>(imp.id),
        certificate: expect.stringContaining('BEGIN CERTIFICATE'),
      },
    ],
  });
});

test('it installs nothing at a wake of a guest that has the certificate', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  expect(ctx.installs).toHaveLength(1);
});

test("it installs this host's certificate in a granted guest that arrives with its memory", async () => {
  const installs: string[] = [];

  const ctx = await setupMoveHosts({
    isShared: true,
    isGrantsKept: true,
    target: {
      installBundle: (vsockPath) => {
        installs.push(vsockPath);

        return Promise.resolve();
      },
    },
  });

  await createUbuntuImage(ctx.source);

  const imp = await createReadyImp(ctx.source.client, { name: 'dev', image: 'ubuntu' });

  const secret = { name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' } as const;

  await ctx.source.client.secrets.add(secret);
  await ctx.target.client.secrets.add(secret);
  await ctx.source.client.grants.add({ name: 'dev', secret: 'gh' });

  // the wake installs the certificate of the source
  await ctx.source.client.imps.sleep({ name: 'dev' });
  await ctx.source.client.imps.wake({ name: 'dev' });
  await ctx.source.client.imps.sleep({ name: 'dev' });

  const onSource = await listInstalledCertificates(ctx.source.db);
  const bootsBefore = await listColdBoots(ctx.source.db, imp.id);

  await ctx.runMove('dev');

  const onArrival = await listInstalledCertificates(ctx.target.db);

  await ctx.target.client.imps.wake({ name: 'dev' });

  const onTarget = await listInstalledCertificates(ctx.target.db);
  const boots = await listColdBoots(ctx.target.db, imp.id);

  const row = {
    impID: toTagged<ImpID>(imp.id),
    certificate: expect.stringContaining('BEGIN CERTIFICATE'),
  };

  expect({
    onSource,
    onArrival,
    onTarget,
    installs: installs.length,
    boots,
  }).toStrictEqual({
    onSource: [row],
    onArrival: [],
    onTarget: [row],
    installs: 1,
    boots: bootsBefore,
  });
});

test('it installs nothing at the start of an imp with no grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  expect(ctx.installs).toStrictEqual([]);
});

test('it installs again in a new VM after a checkpoint restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const before = await readImpByName(ctx.db, 'dev');

  invariant(before);

  await ctx.impd.broker.prepareGuest(before, buildStubDial('reachable'));
  await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: checkpoint.id });

  const atRestore = ctx.installs.length;

  const after = await readImpByName(ctx.db, 'dev');

  invariant(typeof after?.vmId === 'string');

  const setUp = await ctx.impd.broker.prepareGuest(after, buildStubDial('reachable'));

  expect({
    isNewVM: after.vmId !== before.vmId,
    atRestore,
    setUp,
    atCommand: ctx.installs.length,
  }).toStrictEqual({
    isNewVM: true,
    atRestore: 1,
    setUp: { vmId: after.vmId, env: expect.toBeArray() },
    atCommand: 2,
  });
});

test('it starts no install for a start that no longer waits for it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  const setUp = ctx.impd.broker.setUpGuest(
    { id: imp.id, name: imp.name, vmId: imp.vmId },
    buildStubDial('reachable'),
    AbortSignal.abort(new Error('the hook gave no answer')),
  );

  await expect(setUp).rejects.toThrowWithMessage(Error, 'the hook gave no answer');

  expect(ctx.installs).toStrictEqual([]);
});

test('it gives no broker variables to an imp that runs no VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.imps.stop({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const setUp = await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  expect(setUp).toStrictEqual({
    kind: 'refused',
    code: 'BROKER_NOT_READY',
    message: 'the imp is not running; start it first',
  });
});

test('it leaves the imp running and stores an event when the install fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = ctx.fake.findVsockPath(imp.id);

  invariant(vsockPath !== null);

  ctx.unreachable.add(vsockPath);

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.imps.sleep({ name: 'dev' });

  const seen = await ctx.client.events.snapshot();
  const woken = await ctx.client.imps.wake({ name: 'dev' });
  const page = await ctx.client.events.list(seen.position);

  const failures = page.events.filter((event) => event.ev === 'broker.setup-failed');

  expect({ state: woken.state, failures }).toStrictEqual({
    state: 'running',
    failures: [
      {
        // oxlint-disable-next-line id-length -- `v` is the event format's version field
        v: 1,
        at: expect.any(Date),
        seq: expect.any(Number),
        logID: expect.any(String),
        ev: 'broker.setup-failed',
        name: 'dev',
        impID: imp.id,
        reason: 'ENOENT: no such file or directory',
      },
    ],
  });
});

test('it installs once more after a kill between the install and its row', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'before-commit',
    table: 'broker_trust',
  });

  const ctx = await setupTest(killer.wrap);

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const cut = ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  ignoreRejection(cut, 'the process stopped before the call could answer');

  await killer.stopped;

  await ctx.restartImpd();

  const atRestart = await listInstalledCertificates(ctx.db);

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const atWake = await listInstalledCertificates(ctx.db);

  expect({ atRestart, installs: ctx.installs.length, atWake }).toStrictEqual({
    atRestart: [],
    installs: 2,
    atWake: [
      {
        impID: toTagged<ImpID>(imp.id),
        certificate: expect.stringContaining('BEGIN CERTIFICATE'),
      },
    ],
  });
});

test('it forgets the install of a VM once the imp stops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const dial = buildStubDial('reachable');

  await ctx.impd.broker.prepareGuest(imp, dial);
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.impd.broker.prepareGuest(imp, dial);

  const vsockPath = ctx.fake.findVsockPath(imp.id);

  invariant(vsockPath !== null);

  expect(ctx.installs).toStrictEqual([vsockPath, vsockPath]);
});

test('it keeps the old value and makes no new file when a replace clashes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });

  await ctx.client.secrets.add({
    name: 'claude',
    kind: 'anthropic',
    value: 'ghp_SECRETVALUE0123456789',
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev', secret: 'claude' });

  const before = await readStoredSecret(ctx.db, 'claude');

  const clash = ctx.client.secrets.add({
    name: 'claude',
    kind: 'custom',
    value: 'other',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    replace: true,
  });

  await expect(clash).rejects.toMatchObject({ code: 'CONFLICT' });

  invariant(before);

  const after = await readStoredSecret(ctx.db, 'claude');
  const value = await readFile(join(ctx.dataDir, 'secrets', before.valueFile), 'utf8');
  const files = await readdir(join(ctx.dataDir, 'secrets'));

  expect(after).toStrictEqual(before);
  expect(value).toBe('ghp_SECRETVALUE0123456789');
  expect(files).toHaveLength(2);
});

test('it logs a grant change it could not apply rather than throw', async () => {
  const ctx = await setupTest();

  await runSql(ctx.db, 'ALTER TABLE grants RENAME TO grants_gone');

  await ctx.impd.secrets.applyGrants();

  expect(ctx.logs).toContainEqual(
    expect.toStartWith('WARNING impd.broker could not apply grants: '),
  );
});

test('it logs an audit row it could not write and still answers the request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await runSql(
    ctx.db,
    `CREATE TRIGGER fail_audit BEFORE INSERT ON broker_audit
    BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
  );

  network.use(http.get('https://api.github.com/user', () => HttpResponse.text('from upstream')));

  const port = await ctx.impd.broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  onTestFinished(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const chunks: Buffer[] = [];
  const ended = Promise.withResolvers<void>();

  secure.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  secure.once('end', ended.resolve);
  secure.write('GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n');

  await ended.promise;

  const logged = await waitFor(() => {
    const line = ctx.logs.find((each) => each.startsWith('WARNING impd.broker audit write failed'));

    invariant(line !== undefined);

    return line;
  });

  expect(Buffer.concat(chunks).toString()).toMatch(/^HTTP\/1\.1 200 [\s\S]*from upstream$/u);
  expect(logged).toBe('WARNING impd.broker audit write failed: forced failure');
});

test('it refuses a tunnel into the imps’ IPv6 prefix', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const prefix = parsePrefix64('fd12:3456:789a:1::/64');

  invariant(prefix);

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  guests.replaceLease(0, imp.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: { prefix },
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  guest.write('CONNECT [fd12:3456:789a:1::9]:443 HTTP/1.1\r\n\r\n');

  const reply = await guest.reply;

  expect(reply).toBe(
    'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: 82\r\nconnection: close\r\n\r\n' +
      'fd12:3456:789a:1::9 resolves to fd12:3456:789a:1::9, which a tunnel may not reach\n',
  );
});

test('it dials a public IPv6 address when impd has IPv6', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const prefix = parsePrefix64('fd12:3456:789a:1::/64');

  invariant(prefix);

  const dialled: string[] = [];

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  guests.replaceLease(0, imp.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: { prefix },
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
    dialTunnel: (host) => {
      dialled.push(host);

      return createConnection({ host: '127.0.0.1', port: target.port });
    },
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  guest.write(
    'CONNECT [2606:4700::1111]:443 HTTP/1.1\r\n\r\nGET / HTTP/1.1\r\nHost: example.com\r\n\r\n',
  );

  const reply = await guest.reply;

  expect(reply).toBe(
    'HTTP/1.1 200 Connection Established\r\n\r\n' +
      'HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\ntunnel',
  );

  expect(dialled).toStrictEqual(['2606:4700::1111']);
  expect(target.received).toStrictEqual(['GET / HTTP/1.1\r\nHost: example.com\r\n\r\n']);
});

test('it refuses every IPv6 tunnel when impd has no IPv6', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  guests.replaceLease(0, imp.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  guest.write('CONNECT [2606:4700::1111]:443 HTTP/1.1\r\n\r\n');

  const reply = await guest.reply;

  expect(reply).toBe(
    'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: 74\r\nconnection: close\r\n\r\n' +
      '2606:4700::1111 resolves to 2606:4700::1111, which a tunnel may not reach\n',
  );
});

test('it refuses a request on a granted host once the lease of its connection has retired', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  guests.replaceLease(0, imp.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const chunks: Buffer[] = [];
  const ended = Promise.withResolvers<void>();

  secure.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  secure.once('end', ended.resolve);

  await new Promise<void>((resolve) => {
    secure.once('secureConnect', resolve);
  });

  guests.retireLease(0);
  secure.write('GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n');

  await ended.promise;

  expect(Buffer.concat(chunks).toString()).toMatch(
    /^HTTP\/1\.1 403 [\s\S]*no credential is granted/u,
  );
});

test('it sends nothing for a guest whose address passed to another imp during a wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'other' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.grants.add({ name: 'other', secret: 'gh' });

  const dev = await readImpByName(ctx.db, 'dev');
  const other = await readImpByName(ctx.db, 'other');

  invariant(dev);
  invariant(other);

  const sent: string[] = [];

  network.use(
    http.all('https://api.github.com/*', (info) => {
      sent.push(info.request.url);

      return HttpResponse.text('from upstream');
    }),
  );

  const gate = buildQueryGate('secrets');
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  guests.replaceLease(0, dev.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets({
      db: gate.wrap(ctx.db),
      dataDir: ctx.dataDir,
      tickers: ctx.tickers,
    }),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const ended = Promise.withResolvers<void>();

  secure.resume();
  secure.once('end', ended.resolve);

  await new Promise<void>((resolve) => {
    secure.once('secureConnect', resolve);
  });

  gate.arm();
  secure.write('GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n');

  await gate.reached;

  guests.replaceLease(0, other.id);
  gate.release();

  await ended.promise;

  expect(sent).toStrictEqual([]);
});

test('it gives the next lease of a slot a refusal budget of its own', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const nowMs = Date.now();

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    now: () => nowMs,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());

  const refuse = async (): Promise<void> => {
    const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

    guest.write('GET / HTTP/1.1\r\n\r\n');

    await guest.reply;
  };

  guests.replaceLease(0, imp.id);

  // one more than the budget of a second, on a clock that stands still
  for (let attempt = 0; attempt < 21; attempt += 1) {
    await refuse();
  }

  guests.replaceLease(0, imp.id);

  await refuse();

  const rows = await waitFor(async () => {
    const refused = await ctx.client.audit.refused({ name: 'dev', limit: 1000 });

    expect(refused).toHaveLength(21);

    return refused;
  });

  expect(rows).toHaveLength(21);
});

test('it gives a different imp on a reused slot a plain tunnel, not the credential of the first imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'other' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const dev = await readImpByName(ctx.db, 'dev');
  const other = await readImpByName(ctx.db, 'other');

  invariant(dev);
  invariant(other);

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  guests.replaceLease(0, dev.id);
  guests.retireLease(0);
  guests.replaceLease(0, other.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    resolveTunnelTarget: () => Promise.resolve('203.0.113.5'),
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
    dialTunnel: () => createConnection({ host: '127.0.0.1', port: target.port }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  guest.write(
    'CONNECT api.github.com:443 HTTP/1.1\r\n\r\nGET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n',
  );

  await guest.reply;

  expect(target.received).toStrictEqual(['GET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n']);
});

test('it gives the next lease of the same imp on a slot the grant of that imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  network.use(
    http.get('https://api.github.com/user', (info) =>
      HttpResponse.text(info.request.headers.get('authorization') ?? 'no credential'),
    ),
  );

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  guests.replaceLease(0, dev.id);
  guests.retireLease(0);
  guests.replaceLease(0, dev.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const chunks: Buffer[] = [];
  const ended = Promise.withResolvers<void>();

  secure.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  secure.once('end', ended.resolve);
  secure.write('GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n');

  await ended.promise;

  expect(Buffer.concat(chunks).toString()).toMatch(
    /^HTTP\/1\.1 200 [\s\S]*Bearer ghp_SECRETVALUE0123456789$/u,
  );
});

test('it leaves no refusal count for a lease whose request is refused while the lease drains', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const gate = buildQueryGate('secrets');
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const lease = guests.replaceLease(0, dev.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: gate.wrap(ctx.db),
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets({
      db: gate.wrap(ctx.db),
      dataDir: ctx.dataDir,
      tickers: ctx.tickers,
    }),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const ended = Promise.withResolvers<void>();

  secure.resume();
  secure.once('end', ended.resolve);

  await new Promise<void>((resolve) => {
    secure.once('secureConnect', resolve);
  });

  gate.arm();

  secure.write(
    'POST /user HTTP/1.1\r\nHost: api.github.com\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
  );

  await gate.reached;

  guests.retireLease(0);

  const drained = broker.endLease(lease);

  gate.release();

  await Promise.all([ended.promise, drained]);

  expect(broker.hasRefusalCount(lease.leaseId)).toBeFalse();
});

test('it drops the refusal count of a lease that refused a request when the lease drains', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const lease = guests.replaceLease(0, dev.id);

  // the broker counts refusals per second, so a request that crosses into the next one has no count
  const startedAt = Date.now();

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: () => startedAt,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets(ctx),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const ended = Promise.withResolvers<void>();

  secure.resume();
  secure.once('end', ended.resolve);

  secure.write(
    'POST /user HTTP/1.1\r\nHost: api.github.com\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
  );

  await ended.promise;

  expect(broker.hasRefusalCount(lease.leaseId)).toBeTrue();

  guests.retireLease(0);

  await broker.endLease(lease);

  expect(broker.hasRefusalCount(lease.leaseId)).toBeFalse();
});

test('it counts no refusal for a lease that retired while its request was under way, before any drain', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRETVALUE0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { methods: ['GET'] } });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const gate = buildQueryGate('secrets');
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const lease = guests.replaceLease(0, dev.id);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: gate.wrap(ctx.db),
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets: await createTestSecrets({
      db: gate.wrap(ctx.db),
      dataDir: ctx.dataDir,
      tickers: ctx.tickers,
    }),
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

  const established = Promise.withResolvers<Socket>();

  const tunnel = createConnection({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }, () => {
    tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
  });

  ctx.stack.defer(() => {
    tunnel.destroy();
  });

  tunnel.once('data', () => {
    established.resolve(tunnel);
  });

  const secure = connectTls({
    socket: await established.promise,
    servername: 'api.github.com',
    ca,
  });

  const ended = Promise.withResolvers<void>();

  secure.resume();
  secure.once('end', ended.resolve);

  await new Promise<void>((resolve) => {
    secure.once('secureConnect', resolve);
  });

  gate.arm();

  secure.write(
    'POST /user HTTP/1.1\r\nHost: api.github.com\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
  );

  await gate.reached;

  guests.retireLease(0);
  gate.release();

  await ended.promise;

  expect(broker.hasRefusalCount(lease.leaseId)).toBeFalse();
});

test('it drops the refusal count of a lease that is no longer open when it applies grants', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const lease = guests.replaceLease(0, imp.id);

  const secrets = await createTestSecrets(ctx);

  const broker = createImpdBroker({
    ca: ctx.brokerCA,
    readRouteDevice: () => Promise.resolve('eth0'),
    sendWithCA: createSendWithCA(fetch),
    readPolicy: ctx.impd.policies.readPolicy,
    now: Date.now,
    ...guests.deps,
    config: ctx.config,
    db: ctx.db,
    storage: ctx.brokerTables,
    imps: ctx.brokerImps,
    secrets,
    timer: ctx.tickers.timer,
    resolveUpstream: resolvePublicUpstream,
    reach: createReachPolicy({
      subnet: ctx.config.subnet,
      deny: [],
      ipv6: null,
      now: Date.now,
      ...buildStubHostRoutes().deps,
    }),
  });

  ctx.stack.defer(() => broker.stop());

  const port = await broker.listen(claimFreePorts(1).take());
  const guest = await startStubBrokerGuestSocket(ctx.stack, { port, address: '127.0.0.2' });

  guest.write('GET / HTTP/1.1\r\n\r\n');

  await guest.reply;

  guests.retireLease(0);

  await secrets.applyGrants();

  expect(broker.hasRefusalCount(lease.leaseId)).toBeFalse();
});

test.each([
  [
    'a change of scope',
    (host: GrantHost) =>
      seedGrant(host, 'dev', 'app', {
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['gadgets'] },
      }),
  ],
  ['a revoke', (host: GrantHost) => revokeGrant(host, 'dev', 'app')],
])(
  'it serves no token of a grant’s old scope after %s that overlaps a grant back to it',
  async (_change, leave) => {
    const ctx = await setupTest();
    const app = await ctx.createScopedApp();

    ctx.github.repos.seed({ fullName: 'octo-org/widgets' });
    ctx.github.repos.seed({ fullName: 'octo-org/gadgets' });

    ctx.github.installations.seed({
      appID: app.id,
      account: 'octo-org',
      tokens: ['ghs_first', 'ghs_second'],
    });

    network.use(
      http.get('https://api.github.com/user', (info) =>
        HttpResponse.text(info.request.headers.get('authorization') ?? 'no credential'),
      ),
    );

    const dev = await readImpByName(ctx.db, 'dev');

    invariant(dev);

    const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

    guests.replaceLease(0, dev.id);

    const secrets = await createTestSecrets(ctx);

    const broker = createImpdBroker({
      ca: ctx.brokerCA,
      readRouteDevice: () => Promise.resolve('eth0'),
      sendWithCA: createSendWithCA(fetch),
      readPolicy: ctx.impd.policies.readPolicy,
      now: Date.now,
      ...guests.deps,
      config: ctx.config,
      db: ctx.db,
      storage: ctx.brokerTables,
      imps: ctx.brokerImps,
      secrets,
      timer: ctx.tickers.timer,
      resolveUpstream: resolvePublicUpstream,
      reach: createReachPolicy({
        subnet: ctx.config.subnet,
        deny: [],
        ipv6: null,
        now: Date.now,
        ...buildStubHostRoutes().deps,
      }),
    });

    ctx.stack.defer(() => broker.stop());

    const port = await broker.listen(claimFreePorts(1).take());
    const ca = await readFile(join(ctx.dataDir, 'broker', 'ca', 'ca.pem'), 'utf8');

    const readAuthorization = async (): Promise<string> => {
      const established = Promise.withResolvers<Socket>();

      const tunnel = createConnection(
        { host: '127.0.0.1', port, localAddress: '127.0.0.2' },
        () => {
          tunnel.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');
        },
      );

      ctx.stack.defer(() => {
        tunnel.destroy();
      });

      tunnel.once('data', () => {
        established.resolve(tunnel);
      });

      const secure = connectTls({
        socket: await established.promise,
        servername: 'api.github.com',
        ca,
      });

      const chunks: Buffer[] = [];
      const ended = Promise.withResolvers<void>();

      secure.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      secure.once('end', ended.resolve);
      secure.write('GET /user HTTP/1.1\r\nHost: api.github.com\r\nConnection: close\r\n\r\n');

      await ended.promise;

      return Buffer.concat(chunks).toString().split('\r\n\r\n')[1] ?? '';
    };

    const widgets = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] } as const;
    const host = { db: ctx.db, secrets };

    await seedGrant(host, 'dev', 'app', { scope: widgets });
    await readAuthorization();

    await Promise.all([leave(host), seedGrant(host, 'dev', 'app', { scope: widgets })]);

    const authorization = await readAuthorization();

    expect(authorization).toBe('Bearer ghs_second');
  },
);

test('it installs the broker CA within the first wake of a granted imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, 'dev', 'gh');
  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);
  await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);

  expect(ctx.installs).toHaveLength(1);
});

test('it wakes the imp, and logs why, when the row of its broker CA cannot be written', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, 'dev', 'gh');
  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  await runSql(
    ctx.db,
    `CREATE TRIGGER refuse_trust_row BEFORE INSERT ON broker_trust
    BEGIN SELECT RAISE(ABORT, 'trust rows refused'); END`,
  );

  const lines = captureImpdLogs();

  const woken = await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);

  expect(woken.state).toBe('running');

  expect(lines).toContain(
    'WARNING impd.imps imp=dev the broker CA is installed, and its row is not written: trust rows refused',
  );
});

test('it cancels refresh work before closing the listener', async () => {
  const ctx = await setupTest();

  const before = ctx.tickers.readDelays()['oauth-refresh'];

  await ctx.secrets.stopRefreshes();

  const after = ctx.tickers.readDelays()['oauth-refresh'];

  expect({ before, after }).toStrictEqual({ before: 0, after: undefined });
});

test('it waits to schedule its first refresh until the daemon starts loops', async () => {
  const ctx = await setupTest();

  const timers = buildStubTickerTimer();

  const restarted = await createTestSecrets({ db: ctx.db, dataDir: ctx.dataDir, tickers: timers });

  ctx.stack.defer(() => restarted.stopRefreshes());

  const before = timers.readDelays();

  restarted.startRefreshes();

  expect({ before, after: timers.readDelays() }).toStrictEqual({
    before: {},
    after: { 'oauth-refresh': 0 },
  });
});
