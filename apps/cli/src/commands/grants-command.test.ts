import { expect, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { createImpClient } from '@impz/client';
import {
  buildImagePaths,
  buildMockGithubAppKey,
  buildMockNewImage,
  createImage,
  createStubGithubAppEndpoint,
  startStubImpdRelease,
} from '@impz/daemon/test-utils';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const sendRequest = (request: Request) => harness.impd.api.app.handle(request);

  return {
    stack,
    dataDir: harness.dataDir,
    db: harness.db,
    sendRequest,
    rootToken,
    client: createImpClient({ url: 'http://impd.test', token: rootToken, fetch: sendRequest }),
    url: harness.url,
  };
}

test('it grants no repos on an impd from before grant scopes, which would grant the whole installation', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['grantScopes'],
  });

  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'app', '--repos', 'octo-org/widgets', '--human'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd is older than 9.0.0 and would grant the whole installation; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it grants a secret for the methods and paths given', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const result = await runCLIInProcess({
    args: [
      'grants',
      'add',
      'dev',
      'gh',
      '--methods',
      'GET,HEAD',
      '--paths',
      '/repos/*/*/issues,/user',
      '--human',
    ],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const grants = await ctx.client.grants.details({ name: 'dev' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(grants).toStrictEqual([
    {
      secret: 'gh',
      filter: { methods: ['GET', 'HEAD'], paths: ['/repos/*/*/issues', '/user'] },
      scope: null,
    },
  ]);
});

test('it grants a secret for the whole host without --methods or --paths', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'gh', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const grants = await ctx.client.grants.details({ name: 'dev' });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);
});

test('it refuses a path pattern that is not one, before it calls impd', async () => {
  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'gh', '--paths', '/v1/**/x', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: --paths: must be a path such as /v1/messages, with * for one segment and a last /** for the rest\n',
    code: 2,
  });
});

test('it makes no filtered grant on an impd from before grant filters', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['grantFilters'],
  });

  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'gh', '--methods', 'GET', '--human'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd has no grant filters and would grant the whole host; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it lists no grant with its repos on an impd from before grant scopes', async () => {
  const ctx = await setupTest();

  const older = startStubImpdRelease(ctx.stack, ctx.sendRequest, {
    withoutFeatures: ['grantScopes'],
  });

  const result = await runCLIInProcess({
    args: ['grants', 'list', 'dev', '--human'],
    env: { IMP_URL: older.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'impz: this impd is older than 9.0.0 and would not show which repos each grant covers; nothing was changed. Upgrade impd, or use an older imp CLI\n',
    code: 1,
  });

  expect(older.calls).toStrictEqual(['system/features']);
});

test('it lists each grant with the methods and paths it covers', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/**'] },
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'npm' });

  const result = await runCLIInProcess({
    args: ['grants', 'list', 'dev', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: [
      'SECRET  METHODS  PATHS      REPOS',
      'gh      GET      /repos/**  -',
      'npm     *        *          -',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it grants a github-app secret for the repos given, and shows them in the grants', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(...app.handlers);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const granted = await runCLIInProcess({
    args: [
      'grants',
      'add',
      'dev',
      'app',
      '--repos',
      'octo-org/widgets,octo-org/gadgets',
      '--human',
    ],
    env,
  });

  const shown = await runCLIInProcess({ args: ['grants', 'list', 'dev', '--human'], env });

  expect(granted).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(shown).toStrictEqual({
    stdout: [
      'SECRET  METHODS  PATHS  REPOS',
      'app     *        *      octo-org/widgets,octo-org/gadgets',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it grants a github-app secret for every repo of an owner with --repos owner:all', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(...app.handlers);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'app', '--repos', 'octo-org:all', '--human'],
    env,
  });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  const grants = await ctx.client.grants.details({ name: 'dev' });

  expect(grants).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    },
  ]);
});

test('it lists each grant with its repos', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_value' });

  const app = createStubGithubAppEndpoint();

  network.use(...app.handlers);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets', 'gadgets'] },
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'npm' });

  const result = await runCLIInProcess({
    args: ['grants', 'list', 'dev', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: [
      'SECRET  METHODS  PATHS  REPOS',
      'app     *        *      octo-org/widgets,octo-org/gadgets',
      'npm     *        *      -',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it prints each grant with its filter and scope as JSON by default', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const result = await runCLIInProcess({
    args: ['grants', 'list', 'dev'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  const stdout: unknown = JSON.parse(result.stdout);

  expect({ ...result, stdout }).toStrictEqual({
    stdout: [{ secret: 'gh', filter: null, scope: null }],
    stderr: '',
    code: 0,
  });
});

test('it refuses a github-app grant without --repos and says to pass it', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(...app.handlers);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const result = await runCLIInProcess({ args: ['grants', 'add', 'dev', 'app', '--human'], env });

  expect(result.code).toBe(2);
  expect(result.stderr).toStartWith('impz: BAD_REQUEST: ');
  expect(result.stderr).toContain('--repos');
});

test.each([
  ['a bare name', 'widgets', 'takes owner/name pairs'],
  ['two owners', 'octo-org/widgets,gizmo-co/gadgets', 'names repos of one owner'],
  [
    'an owner that is not a login',
    'octo.org/widgets',
    'must be a GitHub user or organization login',
  ],
])('it refuses --repos with %s before it calls impd', async (_name, repos, message) => {
  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'app', '--repos', repos, '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result.code).toBe(2);
  expect(result.stderr).toContain(message);
});

test('it refuses --repos on a secret of another kind', async () => {
  const ctx = await setupTest();

  const env = { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken };
  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const app = createStubGithubAppEndpoint();

  network.use(...app.handlers);
  app.issue('ghs_fake', () => Date.now() + 3_600_000);

  await ctx.client.secrets.add({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'gh', '--repos', 'octo-org/widgets', '--human'],
    env,
  });

  expect(result.code).toBe(2);
  expect(result.stderr).toStartWith('impz: BAD_REQUEST: ');
  expect(result.stderr).toContain('github-app');
  expect(result.stderr).toContain('github');
});

test('it prints an empty object when it grants a secret', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const result = await runCLIInProcess({
    args: ['grants', 'add', 'dev', 'gh'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});

test('it prints an empty object when it takes a secret away', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const result = await runCLIInProcess({
    args: ['grants', 'remove', 'dev', 'gh'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});
