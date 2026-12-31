import { expect, mock, onTestFinished, test } from 'bun:test';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_PRESETS } from '@impz/api';
import type { GithubAppConfig, GrantScope } from '@impz/api';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createFakeGitHub } from '@zgeoff/testing/github';
import type { AppRecord } from '@zgeoff/testing/github';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../../platform/db/list-imps';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import { buildMockGithubAppKey } from '../../../test-utils/network/build-mock-github-app-key';
import { collectMints } from '../../../test-utils/network/collect-mints';
import { interceptMints } from '../../../test-utils/network/intercept-mints';
import { updateMintAnswers } from '../../../test-utils/network/update-mint-answers';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { createTestGrantCopies } from '../../../test-utils/secrets/create-test-grant-copies';
import { resolveTestGrants } from '../../../test-utils/secrets/resolve-test-grants';
import { revokeGrant } from '../../../test-utils/secrets/revoke-grant';
import { seedGrant } from '../../../test-utils/secrets/seed-grant';
import { readCopiedGrants } from '../grants/read-copied-grants';
import { buildValueFile, createSecretFiles } from '../secrets/secret-files';
import { SECRET_KINDS } from '../secrets/secret-kinds';
import { readSecret } from '../storage/read-secret';
import { upsertSecret } from '../storage/upsert-secret';
import { createInstallationTokens } from './create-installation-tokens';
import { parseGithubAppFile } from './github-app-file';
import type { InstallationSecret } from './installation-tokens';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'installation-tokens-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const harness = await startTestImpd(stack, { dataDir });

  await harness.createTestImage('base');

  const files = createSecretFiles(join(dataDir, 'tokens'));
  const clock = { nowMs: Date.UTC(2026, 0, 1) };
  const github = createFakeGitHub({ clock: { now: () => clock.nowMs } });
  const locks = buildKeyedMutex();
  const all: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: 'all' };
  const hourMs = 3_600_000;

  network.use(...github.handlers);

  // runs when a mint has answered and its outcome is about to be recorded
  const hooks: { beforeRecord: (() => Promise<void>) | null } = { beforeRecord: null };

  const grants = await resolveTestGrants({ db: harness.db });

  const startTokens = () =>
    createInstallationTokens({
      db: harness.db,
      checkRepoPins: grants.checkRepoPins,
      files,
      target: {
        send: fetch,
        resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
        timeoutMs: 5000,
      },
      now: () => clock.nowMs,
      withLock: async (name, work) => {
        await hooks.beforeRecord?.();

        return locks.runExclusive(name, work);
      },
    });

  const tokens = startTokens();

  const addApp = async (
    name: string,
    app: Readonly<AppRecord>,
    permissions?: GithubAppConfig['permissions'],
  ): Promise<InstallationSecret> => {
    const valueFile = buildValueFile(name);

    files.write(valueFile, SECRET_KINDS['github-app'].formatValueFile(app.privateKey));

    await seedSecret(harness, {
      name,
      kind: 'github-app',
      rules: SECRET_PRESETS.github.rules,
      env: SECRET_PRESETS.github.env,
      githubApp: { clientId: app.clientID, permissions },
      valueFile,
    });

    const record = await readSecret(harness.db, name);

    invariant(record?.githubApp);

    return {
      name: record.name,
      generation: record.generation,
      valueFile: record.valueFile,
      githubApp: record.githubApp,
    };
  };

  const addImp = async (name: string): Promise<string> => {
    const imp = await createReadyImp(harness.client, { name });

    return imp.id;
  };

  const replace = async (
    name: string,
    app: Readonly<AppRecord>,
    secret: Readonly<InstallationSecret>,
  ): Promise<InstallationSecret> => {
    const newFile = buildValueFile(name);

    files.write(newFile, SECRET_KINDS['github-app'].formatValueFile(app.privateKey));

    await upsertSecret(
      harness.db,
      {
        name,
        kind: 'github-app',
        rules: SECRET_PRESETS.github.rules,
        env: SECRET_PRESETS.github.env,
        githubApp: secret.githubApp,
        valueFile: newFile,
      },
      false,
      () => Promise.resolve(),
    );

    const record = await readSecret(harness.db, name);

    invariant(record?.githubApp);

    return {
      name: record.name,
      generation: record.generation,
      valueFile: record.valueFile,
      githubApp: record.githubApp,
    };
  };

  const grant = (impId: string, name: string, scope: GrantScope = all): Promise<void> =>
    seedGrant({ db: harness.db }, impId, name, { scope });

  return {
    all,
    hourMs,
    db: harness.db,
    files,
    clock,
    github,
    tokens,

    // a token cache with nothing in memory, as after a restart of impd
    restart: startTokens,
    hooks,
    addApp,
    addImp,
    replace,
    grant,
    readFile: async (name: string) => {
      const secret = await readSecret(harness.db, name);

      invariant(secret);

      return parseGithubAppFile(files.read(secret.valueFile) ?? '');
    },
    readRawFile: async (name: string) => {
      const secret = await readSecret(harness.db, name);

      invariant(secret);

      return files.read(secret.valueFile);
    },
  };
}

test('it mints with the App’s signed JWT and the secret’s permissions, and no repositories for all', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    id: 4242,
    permissions: { contents: 'read', pull_requests: 'write' },
    tokens: ['ghs_one'],
  });

  const secret = await ctx.addApp('app', app, { contents: 'read', pull_requests: 'write' });

  await ctx.grant(impId, 'app');

  const minted = await ctx.tokens.read(impId, secret, ctx.all);

  expect(minted).toStrictEqual({
    kind: 'token',
    value: 'ghs_one',
    expiresAt: ctx.clock.nowMs + ctx.hourMs,
  });

  const mints = collectMints(ctx.github.requests);

  expect(mints).toStrictEqual([
    {
      method: 'POST',
      path: '/app/installations/4242/access_tokens',
      headers: expect.objectContaining({
        authorization: expect.stringMatching(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/u),
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      }),
      body: JSON.stringify({ permissions: { contents: 'read', pull_requests: 'write' } }),
    },
  ]);

  const [header = '', claims = '', signature = ''] = (mints[0]?.headers['authorization'] ?? '')
    .replace('Bearer ', '')
    .split('.');

  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toStrictEqual({
    iat: ctx.clock.nowMs / 1000 - 60,
    exp: ctx.clock.nowMs / 1000 + 9 * 60,
    iss: 'Iv1.fakeclient',
  });

  expect(
    verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${claims}`),
      createPublicKey(app.privateKey),
      Buffer.from(signature, 'base64url'),
    ),
  ).toBeTrue();
});

test('it sends no body for a secret with no permissions on all repos', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_one'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  expect(collectMints(ctx.github.requests).map((request) => request.body)).toStrictEqual(['']);
});

test('it sends the scope’s repositories sorted, and mints a token again only for another list', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    permissions: { contents: 'read' },
    tokens: ['ghs_ab', 'ghs_c'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/b' });
  ctx.github.repos.seed({ fullName: 'octo-org/a' });
  ctx.github.repos.seed({ fullName: 'octo-org/c' });

  const secret = await ctx.addApp('app', app, { contents: 'read' });

  const ba: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['b', 'a'] };
  const gadgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['c'] };

  await ctx.grant(impId, 'app', ba);

  const ab = await ctx.tokens.read(impId, secret, ba);

  const sameList = await ctx.tokens.read(impId, secret, {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['a', 'b'],
  });

  await ctx.grant(impId, 'app', gadgets);

  const other = await ctx.tokens.read(impId, secret, gadgets);

  expect([ab, sameList, other]).toMatchObject([
    { value: 'ghs_ab' },
    { value: 'ghs_ab' },
    { value: 'ghs_c' },
  ]);

  expect(collectMints(ctx.github.requests).map((request) => request.body)).toStrictEqual([
    JSON.stringify({ permissions: { contents: 'read' }, repositories: ['a', 'b'] }),
    JSON.stringify({ permissions: { contents: 'read' }, repositories: ['c'] }),
  ]);
});

test('it keeps a list of repositories apart from the whole installation, whatever the list holds', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_all', 'ghs_listed'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/all' });

  const secret = await ctx.addApp('app', app);

  const listed: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['all'] };

  await ctx.grant(impId, 'app');

  const whole = await ctx.tokens.read(impId, secret, ctx.all);

  await ctx.grant(impId, 'app', listed);

  const list = await ctx.tokens.read(impId, secret, listed);

  expect(whole).toMatchObject({ value: 'ghs_all' });
  expect(list).toMatchObject({ value: 'ghs_listed' });
});

test('it keeps no token for a scope that the grant no longer has', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_stale'] });
  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app', {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['widgets'],
  });

  const stale = await ctx.tokens.read(impId, secret, ctx.all);

  expect(stale.kind).toBe('failed');
});

test('it fails a mint whose repo has another ID than the one the grant first reached, and keeps the pin after a restart', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_other'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets', id: 1000 });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  const first = await ctx.tokens.read(impId, secret, scope);

  expect(first).toMatchObject({
    kind: 'token',
    repositories: [{ fullName: 'octo-org/widgets', id: 1000 }],
  });

  // the repo was renamed, and its old name went to another repo
  ctx.github.repos.update('octo-org/widgets', { id: 2000 });

  ctx.clock.nowMs += ctx.hourMs;

  const restarted = ctx.restart();

  const moved = await restarted.read(impId, secret, scope);

  const withoutRepoName: unknown = expect.not.stringContaining('widgets');

  expect(moved).toMatchObject({ kind: 'failed', status: null, error: withoutRepoName });
});

test('it refuses a first mint whose imp is marked for a move before the pins can be stored', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_late'] });
  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  interceptMints(ctx.github, async (granted) => {
    await updateImpMove(ctx.db, impId, 'sending');

    return granted;
  });

  const result = await ctx.tokens.read(impId, secret, scope);
  const copied = await readCopiedGrants(ctx.db, impId);

  expect({
    kind: result.kind,
    pins: copied.scopedGrants.map((granted) => granted.repoPins),
  }).toStrictEqual({ kind: 'failed', pins: [null] });
});

test('it renews a pinned repo by ID and case while the imp is marked for a move', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_second'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['Widgets'] };

  await ctx.grant(impId, 'app', scope);
  await ctx.tokens.read(impId, secret, scope);

  await updateImpMove(ctx.db, impId, 'sending');

  ctx.clock.nowMs += ctx.hourMs;

  const second = await ctx.tokens.read(impId, secret, scope);

  expect(second).toMatchObject({ kind: 'token', value: 'ghs_second' });
});

test('it pins again after the grant’s scope changes', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_second'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });
  ctx.github.repos.seed({ fullName: 'octo-org/gadgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);
  await ctx.tokens.read(impId, secret, scope);

  await ctx.grant(impId, 'app', {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['gadgets'],
  });

  await ctx.grant(impId, 'app', scope);

  ctx.github.repos.update('octo-org/widgets', { id: 2000 });

  ctx.clock.nowMs += ctx.hourMs;

  const second = await ctx.tokens.read(impId, secret, scope);

  expect(second).toMatchObject({ kind: 'token', value: 'ghs_second' });
});

test('it keeps the pins of a grant that is granted again with the same repos in another order', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_other'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });
  ctx.github.repos.seed({ fullName: 'octo-org/gadgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['widgets', 'gadgets'],
  };

  await ctx.grant(impId, 'app', scope);
  await ctx.tokens.read(impId, secret, scope);

  const reordered: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['gadgets', 'widgets'],
  };

  await ctx.grant(impId, 'app', reordered);

  ctx.github.repos.update('octo-org/widgets', { id: 2000 });

  ctx.clock.nowMs += ctx.hourMs;

  const moved = await ctx.tokens.read(impId, secret, reordered);

  expect(moved.kind).toBe('failed');
});

test('it keeps the pins of a grant that a fork copies', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const forkId = await ctx.addImp('copy');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_other'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);
  await ctx.tokens.read(impId, secret, scope);

  const dev = await readImpByName(ctx.db, 'dev');
  const copy = await readImpByName(ctx.db, 'copy');
  const copies = await createTestGrantCopies(ctx.db);

  invariant(dev);
  invariant(copy);

  await withImpTransaction(ctx.db, (trx) => copies.copyForkGrants(trx, dev, copy, () => true));

  ctx.github.repos.update('octo-org/widgets', { id: 2000 });

  const moved = await ctx.tokens.read(forkId, secret, scope);

  expect(moved.kind).toBe('failed');
});

test('it pins a repo named like a property of an object', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_second', 'ghs_third'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/constructor' });
  ctx.github.repos.seed({ fullName: 'octo-org/__proto__' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['constructor', '__proto__'],
  };

  await ctx.grant(impId, 'app', scope);

  const first = await ctx.tokens.read(impId, secret, scope);

  ctx.clock.nowMs += ctx.hourMs;

  const second = await ctx.tokens.read(impId, secret, scope);

  ctx.github.repos.update('octo-org/__proto__', { id: 2000 });

  ctx.clock.nowMs += ctx.hourMs;

  const moved = await ctx.tokens.read(impId, secret, scope);

  expect([first.kind, second.kind, moved.kind]).toStrictEqual(['token', 'token', 'failed']);
});

test('it forgets the token of a scope that its grant has left, so the grant that returns to it is pinned again', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_second'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);
  await ctx.tokens.read(impId, secret, scope);

  ctx.tokens.prune(() => false);

  const again = await ctx.tokens.read(impId, secret, scope);

  expect(again).toMatchObject({ value: 'ghs_second' });
});

test('it hands the scope of each token to the prune', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_first'] });
  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  const widgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', widgets);
  await ctx.tokens.read(impId, secret, widgets);

  const seen: GrantScope[] = [];

  ctx.tokens.prune((_impId, _secretName, _generation, scope) => {
    seen.push(scope);

    return true;
  });

  expect(seen).toStrictEqual([widgets]);
});

test('it forgets the imp’s entries of every scope of a secret but the kept one, expired ones too', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const otherId = await ctx.addImp('other');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_widgets', 'ghs_other', 'ghs_gadgets'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });
  ctx.github.repos.seed({ fullName: 'octo-org/gadgets' });

  const secret = await ctx.addApp('app', app);

  const widgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };
  const gadgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['gadgets'] };

  await ctx.grant(impId, 'app', widgets);
  await ctx.grant(otherId, 'app', widgets);
  await ctx.tokens.read(impId, secret, widgets);
  await ctx.tokens.read(otherId, secret, widgets);
  await ctx.grant(impId, 'app', gadgets);
  await ctx.tokens.read(impId, secret, gadgets);

  ctx.clock.nowMs += ctx.hourMs;

  ctx.tokens.dropSuperseded(impId, 'app', { generation: secret.generation, scope: gadgets });

  const seen: [string, GrantScope][] = [];

  ctx.tokens.prune((entryImpId, _secretName, _generation, scope) => {
    seen.push([entryImpId, scope]);

    return true;
  });

  expect(seen).toIncludeSameMembers([
    [otherId, widgets],
    [impId, gadgets],
  ]);
});

test('it forgets every entry of the imp and secret when nothing is kept', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_first'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app', ctx.all);
  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.tokens.dropSuperseded(impId, 'app', null);

  const seen: string[] = [];

  ctx.tokens.prune((entryImpId) => {
    seen.push(entryImpId);

    return true;
  });

  expect(seen).toStrictEqual([]);
});

test('it pins no ID for a grant of every repo', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_all'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  const row = await ctx.db
    .selectFrom('grants')
    .select('repo_pins')
    .where('imp_id', '=', impId)
    .executeTakeFirstOrThrow();

  expect(row.repo_pins).toBeNull();
});

test('it mints again for a secret replaced with the same binding, which keeps its generation', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_old', 'ghs_new'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  const replaced = await ctx.replace('app', app, secret);

  expect(replaced.generation).toBe(secret.generation);

  const after = await ctx.tokens.read(impId, replaced, ctx.all);

  expect(after).toMatchObject({ value: 'ghs_new' });
});

test('it never serves a token across imps, and keeps one for each', async () => {
  const ctx = await setupTest();
  const first = await ctx.addImp('one');
  const second = await ctx.addImp('two');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_first', 'ghs_second'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(first, 'app');
  await ctx.grant(second, 'app');

  const results = [
    await ctx.tokens.read(first, secret, ctx.all),
    await ctx.tokens.read(second, secret, ctx.all),
    await ctx.tokens.read(first, secret, ctx.all),
  ];

  expect(results).toMatchObject([
    { value: 'ghs_first' },
    { value: 'ghs_second' },
    { value: 'ghs_first' },
  ]);
});

test('it serves a cached token while it has more than 10 minutes left, and mints a new one after', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_old', 'ghs_new'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += ctx.hourMs - 10 * 60_000 - 1;

  const early = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 1;

  const late = await ctx.tokens.read(impId, secret, ctx.all);

  expect([early, late]).toMatchObject([{ value: 'ghs_old' }, { value: 'ghs_new' }]);
});

test('it keeps serving the old token when the new mint fails, until it expires', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_old'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  interceptMints(ctx.github, () => Response.json({ message: 'try later' }, { status: 503 }));

  ctx.clock.nowMs += ctx.hourMs - 5 * 60_000;

  const stillOld = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 31_000;

  const retried = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 5 * 60_000;

  const expired = await ctx.tokens.read(impId, secret, ctx.all);

  expect([stillOld, retried]).toMatchObject([{ value: 'ghs_old' }, { value: 'ghs_old' }]);
  expect(expired.kind).toBe('failed');
  expect(collectMints(ctx.github.requests)).toHaveLength(4);
});

test('it shares one mint between requests that arrive together', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_one'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  const results = await Promise.all([
    ctx.tokens.read(impId, secret, ctx.all),
    ctx.tokens.read(impId, secret, ctx.all),
    ctx.tokens.read(impId, secret, ctx.all),
  ]);

  expect(
    results.map((result) => (result.kind === 'token' ? result.value : result.kind)),
  ).toStrictEqual(['ghs_one', 'ghs_one', 'ghs_one']);

  expect(collectMints(ctx.github.requests)).toHaveLength(1);
});

test('it calls GitHub for a failing key once in 30 seconds, and answers each request with GitHub’s status and message', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const installation = ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    permissions: { actions: 'read' },
    tokens: ['ghs_later'],
  });

  const secret = await ctx.addApp('app', app, { actions: 'write' });

  await ctx.grant(impId, 'app');

  const first = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 29_000;

  const second = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.github.installations.update(installation.id, { permissions: { actions: 'write' } });

  ctx.clock.nowMs += 1000;

  const third = await ctx.tokens.read(impId, secret, ctx.all);

  const failure = {
    kind: 'failed' as const,
    status: 422,
    message: 'The permissions requested are not granted to this installation.',
    error: 'HTTP 422 from GitHub',
  };

  expect([first, second]).toStrictEqual([failure, failure]);
  expect(third).toMatchObject({ kind: 'token', value: 'ghs_later' });
  expect(collectMints(ctx.github.requests)).toHaveLength(2);
});

test.each([
  [503, 503, 'HTTP 503 from GitHub'],
  [404, 404, 'HTTP 404 from GitHub'],
])('it reports GitHub’s %s as status %s and the error %s', async (answered, status, error) => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org' });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  interceptMints(ctx.github, () => Response.json({ message: 'Not Found' }, { status: answered }));

  const failed = await ctx.tokens.read(impId, secret, ctx.all);

  expect(failed).toMatchObject({
    kind: 'failed',
    status,
    error,
  });
});

test('it reports no status when GitHub gives no answer', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org' });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  interceptMints(ctx.github, () => Response.error());

  const failed = await ctx.tokens.read(impId, secret, ctx.all);

  expect(failed).toMatchObject({
    kind: 'failed',
    status: null,
    error: expect.stringContaining('no answer from GitHub'),
  });
});

test.each([
  [
    'permissions that differ from the secret’s',
    { permissions: { contents: 'write', metadata: 'read' } },
  ],
  [
    'a permission the secret did not ask for',
    { permissions: { contents: 'read', issues: 'read' } },
  ],
  [
    'repositories that differ from the scope’s',
    { repositories: [{ id: 1000, full_name: 'octo-org/other' }] },
  ],
])('it treats a token with %s as a failed mint and uses none of it', async (_name, change) => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    permissions: { contents: 'read' },
    tokens: ['ghs_wrong'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app, { contents: 'read' });

  const scope: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['widgets'],
  };

  await ctx.grant(impId, 'app', scope);

  updateMintAnswers(ctx.github, () => change);

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result).toMatchObject({ kind: 'failed', status: null });
  expect(JSON.stringify(result)).not.toInclude('ghs_wrong');
});

test('it accepts GitHub’s own read access to metadata beside the secret’s permissions', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    permissions: { contents: 'read' },
    tokens: ['ghs_one'],
  });

  const secret = await ctx.addApp('app', app, { contents: 'read' });

  await ctx.grant(impId, 'app');

  updateMintAnswers(ctx.github, () => ({ permissions: { contents: 'read', metadata: 'read' } }));

  const minted = await ctx.tokens.read(impId, secret, ctx.all);

  expect(minted).toMatchObject({ kind: 'token' });
});

test('it records each mint’s outcome in the secret’s value file, with GitHub’s status and never its message', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const installation = ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    permissions: { actions: 'read' },
    tokens: ['ghs_one'],
  });

  const secret = await ctx.addApp('app', app, { actions: 'write' });

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  const failed = await ctx.readFile('app');

  ctx.github.installations.update(installation.id, { permissions: { actions: 'write' } });

  ctx.clock.nowMs += 60_000;

  await ctx.tokens.read(impId, secret, ctx.all);

  const ready = await ctx.readFile('app');

  expect(failed).toMatchObject({
    status: 'failed',
    lastMintAt: Date.UTC(2026, 0, 1),
    error: 'HTTP 422 from GitHub',
  });

  expect(ready).toMatchObject({
    status: 'ready',
    lastMintAt: Date.UTC(2026, 0, 1) + 60_000,
    error: null,
  });
});

test('it never writes an installation token to the value file', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_SECRETTOKEN'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  const text = await ctx.readRawFile('app');

  expect(text).not.toInclude('ghs_SECRETTOKEN');
});

test('it forgets a token only when the value is the cached one', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_one', 'ghs_two'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.tokens.drop(impId, secret, ctx.all, 'ghs_other');

  const kept = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.tokens.drop(impId, secret, ctx.all, 'ghs_one');

  const replaced = await ctx.tokens.read(impId, secret, ctx.all);

  expect([kept, replaced]).toMatchObject([{ value: 'ghs_one' }, { value: 'ghs_two' }]);
});

test('it mints a new token after an upstream 401 for a request that can be sent again, once in 5 minutes', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_one', 'ghs_two', 'ghs_three', 'ghs_four'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  const first = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_one',
    canRetry: true,
  });

  const second = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_two',
    canRetry: true,
  });

  expect(collectMints(ctx.github.requests)).toHaveLength(2);

  const afterRejection = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 5 * 60_000;

  const later = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_three',
    canRetry: true,
  });

  expect([first, second, later]).toStrictEqual([true, false, true]);
  expect(afterRejection).toMatchObject({ value: 'ghs_three' });
  expect(collectMints(ctx.github.requests)).toHaveLength(4);
});

test.each([true, false])(
  'it forgets a rejected token inside the 5 minute window too, when the request can be sent again: %p',
  async (canRetry) => {
    const ctx = await setupTest();
    const impId = await ctx.addImp('dev');

    const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

    ctx.github.installations.seed({
      appID: app.id,
      account: 'octo-org',
      tokens: ['ghs_one', 'ghs_two', 'ghs_three'],
    });

    const secret = await ctx.addApp('app', app);

    await ctx.grant(impId, 'app');
    await ctx.tokens.read(impId, secret, ctx.all);
    await ctx.tokens.reject(impId, secret, ctx.all, { token: 'ghs_one', canRetry: true });

    const resend = await ctx.tokens.reject(impId, secret, ctx.all, { token: 'ghs_two', canRetry });
    const next = await ctx.tokens.read(impId, secret, ctx.all);

    expect(resend).toBeFalse();
    expect(next).toMatchObject({ value: 'ghs_three' });
  },
);

test('it answers that a request is sent again when the mint that follows a 401 fails, and gives the next read the failure', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const installation = ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    permissions: { actions: 'write' },
    tokens: ['ghs_one'],
  });

  const secret = await ctx.addApp('app', app, { actions: 'write' });

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.github.installations.update(installation.id, { permissions: { actions: 'read' } });

  const resend = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_one',
    canRetry: true,
  });

  const next = await ctx.tokens.read(impId, secret, ctx.all);

  expect(resend).toBeTrue();
  expect(next).toMatchObject({ kind: 'failed', status: 422 });
});

test('it drops a token after an upstream 401 for a request with a body, without minting another', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_one', 'ghs_two'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  const resend = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_one',
    canRetry: false,
  });

  expect(resend).toBeFalse();
  expect(collectMints(ctx.github.requests)).toHaveLength(1);

  const next = await ctx.tokens.read(impId, secret, ctx.all);

  expect(next).toMatchObject({ value: 'ghs_two' });
});

test('it keeps no token from a mint that finished after the imp lost its grant', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_late', 'ghs_after'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  const onGranted = mock(() => Promise.resolve()).mockImplementationOnce(async () => {
    await revokeGrant({ db: ctx.db }, impId, 'app');
  });

  interceptMints(ctx.github, async (granted) => {
    await onGranted();

    return granted;
  });

  const result = await ctx.tokens.read(impId, secret, ctx.all);

  expect(result.kind).toBe('failed');

  const recorded = await ctx.readFile('app');

  expect(recorded).toMatchObject({ status: 'ready', lastMintAt: ctx.clock.nowMs });

  await ctx.grant(impId, 'app');

  const after = await ctx.tokens.read(impId, secret, ctx.all);

  expect(after).toMatchObject({ value: 'ghs_after' });
});

test('it keeps no token from a mint that finished after the secret was replaced', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org' });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  interceptMints(ctx.github, async (granted) => {
    await ctx.replace('app', app, secret);

    return granted;
  });

  const result = await ctx.tokens.read(impId, secret, ctx.all);

  expect(result.kind).toBe('failed');
});

test('it keeps no token from a mint when the secret was replaced after GitHub answered', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_old', 'ghs_new'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  ctx.hooks.beforeRecord = async () => {
    ctx.hooks.beforeRecord = null;

    await ctx.replace('app', app, secret);
  };

  const result = await ctx.tokens.read(impId, secret, ctx.all);

  expect(result.kind).toBe('failed');
});

test('it forgets the tokens of a secret and of grants that no longer exist', async () => {
  const ctx = await setupTest();
  const first = await ctx.addImp('one');
  const second = await ctx.addImp('two');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_a', 'ghs_b', 'ghs_c', 'ghs_d'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(first, 'app');
  await ctx.grant(second, 'app');
  await ctx.tokens.read(first, secret, ctx.all);
  await ctx.tokens.read(second, secret, ctx.all);

  ctx.tokens.prune((impId) => impId === second);

  const afterPrune = [
    await ctx.tokens.read(first, secret, ctx.all),
    await ctx.tokens.read(second, secret, ctx.all),
  ];

  ctx.tokens.dropSecret('app');

  const afterDrop = await ctx.tokens.read(second, secret, ctx.all);

  expect(afterPrune).toMatchObject([{ value: 'ghs_c' }, { value: 'ghs_b' }]);
  expect(afterDrop).toMatchObject({ value: 'ghs_d' });
});

test('it tests a secret by asking GitHub for the App, and mints no token', async () => {
  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const tested = await ctx.tokens.test(
    { clientId: 'Iv1.fakeclient', permissions: { issues: 'write' } },
    app.privateKey,
  );

  expect(tested).toStrictEqual({ kind: 'ready' });

  expect(ctx.github.requests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    'GET /app',
  ]);
});

test('it fails a test with GitHub’s status when GitHub refuses the App’s key', async () => {
  const ctx = await setupTest();

  ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const tested = await ctx.tokens.test(
    { clientId: 'Iv1.fakeclient' },
    buildMockGithubAppKey().privateKeyPem,
  );

  expect(tested).toMatchObject({ kind: 'failed', status: 401, error: 'HTTP 401 from GitHub' });
});

test('it fails a test mint with a key that cannot sign, without calling GitHub', async () => {
  const ctx = await setupTest();
  const minted = await ctx.tokens.test({ clientId: 'Iv1.fakeclient' }, 'not a key');

  expect(minted).toMatchObject({ kind: 'failed', status: null });
  expect(ctx.github.requests).toStrictEqual([]);
});

test('it fails a mint for an empty repository list without calling GitHub, which reads it as everything', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_everything'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  const result = await ctx.tokens.read(impId, secret, {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: [],
  });

  expect(result).toMatchObject({ kind: 'failed', status: null });
  expect(ctx.github.requests).toStrictEqual([]);
});

test('it fails a mint for an empty permission set without calling GitHub, which reads it as every permission', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({ appID: app.id, account: 'octo-org', tokens: ['ghs_everything'] });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');

  const result = await ctx.tokens.read(
    impId,
    { ...secret, githubApp: { clientId: 'Iv1.fakeclient', permissions: {} } },
    ctx.all,
  );

  expect(result).toMatchObject({ kind: 'failed', status: null });
  expect(ctx.github.requests).toStrictEqual([]);
});

test('it fails a mint for an owner the App is not installed on, naming the owner, and asks for no token', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'other-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result).toStrictEqual({
    kind: 'failed',
    status: 404,
    message:
      'the GitHub App is not installed on other-org; install it there or grant a repo it covers',
    error: 'the GitHub App is not installed on the grant’s owner',
  });

  expect(collectMints(ctx.github.requests)).toStrictEqual([]);
});

test('it never mints in another account’s installation for a repo of the same name', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_wrong_account'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'other-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result.kind).toBe('failed');

  expect(ctx.github.requests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    'GET /users/other-org/installation',
    'GET /orgs/other-org/installation',
  ]);
});

test('it mints for an organization the App is installed on, after the user lookup misses', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.users.seed({ login: 'gizmo-co', type: 'Organization' });
  ctx.github.repos.seed({ fullName: 'gizmo-co/widgets' });

  ctx.github.installations.seed({
    id: 5151,
    appID: app.id,
    account: 'gizmo-co',
    tokens: ['ghs_org'],
  });

  const secret = await ctx.addApp('app', app);

  const scope: GrantScope = { kind: 'github-app', owner: 'gizmo-co', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result).toMatchObject({
    kind: 'token',
    value: 'ghs_org',
    repositories: [{ fullName: 'gizmo-co/widgets', id: expect.any(Number) }],
  });

  expect(collectMints(ctx.github.requests).map((request) => request.path)).toStrictEqual([
    '/app/installations/5151/access_tokens',
  ]);
});

test('it keeps the tokens of two owners apart, so a grant moved to another owner mints again', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    id: 4242,
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_octo'],
  });

  ctx.github.installations.seed({
    id: 5151,
    appID: app.id,
    account: 'gizmo-co',
    tokens: ['ghs_gizmo'],
  });

  ctx.github.repos.seed({ fullName: 'octo-org/widgets' });
  ctx.github.repos.seed({ fullName: 'gizmo-co/widgets' });

  const secret = await ctx.addApp('app', app);

  const octo: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };
  const gizmo: GrantScope = { kind: 'github-app', owner: 'gizmo-co', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', octo);

  const first = await ctx.tokens.read(impId, secret, octo);

  await ctx.grant(impId, 'app', gizmo);

  const second = await ctx.tokens.read(impId, secret, gizmo);

  expect([first, second]).toMatchObject([
    { kind: 'token', value: 'ghs_octo', repositories: [{ fullName: 'octo-org/widgets' }] },
    { kind: 'token', value: 'ghs_gizmo', repositories: [{ fullName: 'gizmo-co/widgets' }] },
  ]);

  expect(collectMints(ctx.github.requests).map((request) => request.path)).toStrictEqual([
    '/app/installations/4242/access_tokens',
    '/app/installations/5151/access_tokens',
  ]);
});

test('it looks an owner’s installation up once, and again after a mint finds it gone', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  ctx.github.installations.seed({
    appID: app.id,
    account: 'octo-org',
    id: 4242,
    tokens: ['ghs_first', 'ghs_second'],
  });

  const secret = await ctx.addApp('app', app);

  await ctx.grant(impId, 'app');
  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += ctx.hourMs;

  await ctx.tokens.read(impId, secret, ctx.all);

  // the App was removed from the account and installed again, which gives it another ID. The fake
  // removes no installation, so the old one goes to another App.
  const other = ctx.github.apps.seed({ clientID: 'Iv1.otherclient' });

  ctx.github.installations.update(4242, { appID: other.id });

  ctx.github.installations.seed({
    id: 4343,
    appID: app.id,
    account: 'octo-org',
    tokens: ['ghs_third'],
  });

  ctx.clock.nowMs += ctx.hourMs;

  const gone = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += ctx.hourMs;

  const found = await ctx.tokens.read(impId, secret, ctx.all);

  expect([gone.kind, found]).toMatchObject(['failed', { kind: 'token', value: 'ghs_third' }]);

  expect(ctx.github.requests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    'GET /users/octo-org/installation',
    'POST /app/installations/4242/access_tokens',
    'POST /app/installations/4242/access_tokens',
    'POST /app/installations/4242/access_tokens',
    'GET /users/octo-org/installation',
    'POST /app/installations/4343/access_tokens',
  ]);
});
