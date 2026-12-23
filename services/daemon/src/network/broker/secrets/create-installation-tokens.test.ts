import { expect, onTestFinished, test } from 'bun:test';
import { verify } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_PRESETS } from '@impz/api';
import type { GithubAppConfig, GrantScope } from '@impz/api';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import {
  readSecret,
  removeCheckedGrant,
  upsertSecret,
} from '../../../platform/db/create-checked-grant';
import { createForkGrants } from '../../../platform/db/create-fork-grants';
import { writeGrant } from '../../../platform/db/write-grant';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import { buildMockGithubAppKey } from '../../../test-utils/network/build-mock-github-app-key';
import { createStubGithubAppEndpoint } from '../../../test-utils/network/create-stub-github-app-endpoint';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { createInstallationTokens } from './create-installation-tokens';
import { parseGithubAppFile } from './github-app-file';
import type { InstallationSecret } from './installation-tokens';
import { buildValueFile, createSecretFiles } from './secret-files';
import { SECRET_KINDS } from './secret-kinds';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'installation-tokens-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const harness = await startTestImpd(stack, { dataDir });

  await harness.createTestImage('base');

  const files = createSecretFiles(join(dataDir, 'tokens'));
  const clock = { nowMs: Date.UTC(2026, 0, 1) };
  const endpoint = createStubGithubAppEndpoint();
  const key = buildMockGithubAppKey();
  const locks = buildKeyedMutex();
  const all: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: 'all' };
  const hourMs = 3_600_000;

  network.use(...endpoint.handlers);
  endpoint.install('octo-org', '4242');

  // runs when a mint has answered and its outcome is about to be recorded
  const hooks: { beforeRecord: (() => Promise<void>) | null } = { beforeRecord: null };

  const startTokens = () =>
    createInstallationTokens({
      db: harness.db,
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
    permissions?: GithubAppConfig['permissions'],
  ): Promise<InstallationSecret> => {
    const valueFile = buildValueFile(name);

    files.write(valueFile, SECRET_KINDS['github-app'].formatValueFile(key.privateKeyPem));

    await seedSecret(harness, {
      name,
      kind: 'github-app',
      rules: SECRET_PRESETS.github.rules,
      env: SECRET_PRESETS.github.env,
      githubApp: { clientId: 'Iv1.fakeclient', permissions },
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
    secret: Readonly<InstallationSecret>,
  ): Promise<InstallationSecret> => {
    const newFile = buildValueFile(name);

    files.write(newFile, SECRET_KINDS['github-app'].formatValueFile(key.privateKeyPem));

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

  const grant = async (impId: string, name: string, scope: GrantScope = all): Promise<void> => {
    const secret = await readSecret(harness.db, name);

    invariant(secret);

    await writeGrant(harness.db, impId, secret, { filter: undefined, scope });
  };

  return {
    all,
    hourMs,
    db: harness.db,
    files,
    clock,
    endpoint,
    key,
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
    issue: (token: string, lifeMs = hourMs, reply = {}) => {
      endpoint.issue(token, () => clock.nowMs + lifeMs, reply);
    },
  };
}

test('it mints with the App’s signed JWT and the secret’s permissions, and no repositories for all', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app', { contents: 'read', pull_requests: 'write' });

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');

  const minted = await ctx.tokens.read(impId, secret, ctx.all);

  expect(minted).toStrictEqual({
    kind: 'token',
    value: 'ghs_one',
    expiresAt: ctx.clock.nowMs + ctx.hourMs,
  });

  expect(ctx.endpoint.requests).toStrictEqual([
    {
      installationId: '4242',
      authorization: expect.stringMatching(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/u),
      accept: 'application/vnd.github+json',
      apiVersion: '2022-11-28',
      body: { permissions: { contents: 'read', pull_requests: 'write' } },
    },
  ]);

  const [header = '', claims = '', signature = ''] = (ctx.endpoint.requests[0]?.authorization ?? '')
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
      ctx.key.publicKey,
      Buffer.from(signature, 'base64url'),
    ),
  ).toBeTrue();
});

test('it sends no body for a secret with no permissions on all repos', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');

  await ctx.tokens.read(impId, secret, ctx.all);

  expect(ctx.endpoint.requests.map((request) => request.body)).toStrictEqual([null]);
});

test('it sends the scope’s repositories sorted, and mints a token again only for another list', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app', { contents: 'read' });

  const ba: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['b', 'a'] };
  const gadgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['c'] };

  await ctx.grant(impId, 'app', ba);

  ctx.issue('ghs_ab');
  ctx.issue('ghs_c');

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

  expect(ctx.endpoint.requests.map((request) => request.body)).toStrictEqual([
    { permissions: { contents: 'read' }, repositories: ['a', 'b'] },
    { permissions: { contents: 'read' }, repositories: ['c'] },
  ]);
});

test('it keeps a list of repositories apart from the whole installation, whatever the list holds', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const listed: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['all'] };

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_all');
  ctx.issue('ghs_listed');

  const whole = await ctx.tokens.read(impId, secret, ctx.all);

  await ctx.grant(impId, 'app', listed);

  const list = await ctx.tokens.read(impId, secret, listed);

  expect(whole).toMatchObject({ value: 'ghs_all' });
  expect(list).toMatchObject({ value: 'ghs_listed' });
});

test('it keeps no token for a scope that the grant no longer has', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app', {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['widgets'],
  });

  ctx.issue('ghs_stale');

  const stale = await ctx.tokens.read(impId, secret, ctx.all);

  expect(stale.kind).toBe('failed');
});

test('it fails a mint whose repo has another ID than the one the grant first reached, and keeps the pin after a restart', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');

  const first = await ctx.tokens.read(impId, secret, scope);

  expect(first).toMatchObject({
    kind: 'token',
    repositories: [{ fullName: 'octo-org/widgets', id: 1000 }],
  });

  // the repo was renamed, and its old name went to another repo
  ctx.endpoint.giveName('octo-org/widgets', 2000);

  ctx.clock.nowMs += ctx.hourMs;

  ctx.issue('ghs_other');

  const restarted = ctx.restart();

  const moved = await restarted.read(impId, secret, scope);

  const withoutRepoName: unknown = expect.not.stringContaining('widgets');

  expect(moved).toMatchObject({ kind: 'failed', status: null, error: withoutRepoName });
});

test('it accepts a repo with the ID that the grant first reached, in any case', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['Widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');
  ctx.issue('ghs_second');

  await ctx.tokens.read(impId, secret, scope);

  ctx.clock.nowMs += ctx.hourMs;

  const second = await ctx.tokens.read(impId, secret, scope);

  expect(second).toMatchObject({ kind: 'token', value: 'ghs_second' });
});

test('it pins again after the grant’s scope changes', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');

  await ctx.tokens.read(impId, secret, scope);

  await ctx.grant(impId, 'app', {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['gadgets'],
  });

  await ctx.grant(impId, 'app', scope);

  ctx.endpoint.giveName('octo-org/widgets', 2000);

  ctx.clock.nowMs += ctx.hourMs;

  ctx.issue('ghs_second');

  const second = await ctx.tokens.read(impId, secret, scope);

  expect(second).toMatchObject({ kind: 'token', value: 'ghs_second' });
});

test('it keeps the pins of a grant that is granted again with the same repos in another order', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['widgets', 'gadgets'],
  };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');

  await ctx.tokens.read(impId, secret, scope);

  const reordered: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['gadgets', 'widgets'],
  };

  await ctx.grant(impId, 'app', reordered);

  ctx.endpoint.giveName('octo-org/widgets', 2000);

  ctx.clock.nowMs += ctx.hourMs;

  ctx.issue('ghs_other');

  const moved = await ctx.tokens.read(impId, secret, reordered);

  expect(moved.kind).toBe('failed');
});

test('it keeps the pins of a grant that a fork copies', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const forkId = await ctx.addImp('copy');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');

  await ctx.tokens.read(impId, secret, scope);

  await createForkGrants(ctx.db, impId, forkId, null);

  ctx.endpoint.giveName('octo-org/widgets', 2000);
  ctx.issue('ghs_other');

  const moved = await ctx.tokens.read(forkId, secret, scope);

  expect(moved.kind).toBe('failed');
});

test('it pins a repo named like a property of an object', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: ['constructor', '__proto__'],
  };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');
  ctx.issue('ghs_second');

  const first = await ctx.tokens.read(impId, secret, scope);

  ctx.clock.nowMs += ctx.hourMs;

  const second = await ctx.tokens.read(impId, secret, scope);

  ctx.endpoint.giveName('octo-org/__proto__', 2000);

  ctx.clock.nowMs += ctx.hourMs;

  ctx.issue('ghs_third');

  const moved = await ctx.tokens.read(impId, secret, scope);

  expect([first.kind, second.kind, moved.kind]).toStrictEqual(['token', 'token', 'failed']);
});

test('it forgets the token of a scope that its grant has left, so the grant that returns to it is pinned again', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_first');
  ctx.issue('ghs_second');

  await ctx.tokens.read(impId, secret, scope);

  ctx.tokens.prune(() => false);

  const again = await ctx.tokens.read(impId, secret, scope);

  expect(again).toMatchObject({ value: 'ghs_second' });
});

test('it hands the scope of each token to the prune', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const widgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', widgets);

  ctx.issue('ghs_first');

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
  const secret = await ctx.addApp('app');

  const widgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };
  const gadgets: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['gadgets'] };

  await ctx.grant(impId, 'app', widgets);
  await ctx.grant(otherId, 'app', widgets);

  ctx.issue('ghs_widgets', 60_000);
  ctx.issue('ghs_other');

  await ctx.tokens.read(impId, secret, widgets);
  await ctx.tokens.read(otherId, secret, widgets);
  await ctx.grant(impId, 'app', gadgets);

  ctx.issue('ghs_gadgets');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app', ctx.all);

  ctx.issue('ghs_first');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_all');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_old');
  ctx.issue('ghs_new');

  await ctx.tokens.read(impId, secret, ctx.all);

  const replaced = await ctx.replace('app', secret);

  expect(replaced.generation).toBe(secret.generation);

  const after = await ctx.tokens.read(impId, replaced, ctx.all);

  expect(after).toMatchObject({ value: 'ghs_new' });
});

test('it never serves a token across imps, and keeps one for each', async () => {
  const ctx = await setupTest();
  const first = await ctx.addImp('one');
  const second = await ctx.addImp('two');
  const secret = await ctx.addApp('app');

  await ctx.grant(first, 'app');
  await ctx.grant(second, 'app');

  ctx.issue('ghs_first');
  ctx.issue('ghs_second');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_old');
  ctx.issue('ghs_new');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_old');
  ctx.endpoint.refuse(503);
  ctx.endpoint.refuse(503);

  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += ctx.hourMs - 5 * 60_000;

  const stillOld = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 31_000;

  const retried = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 5 * 60_000;

  const expired = await ctx.tokens.read(impId, secret, ctx.all);

  expect([stillOld, retried]).toMatchObject([{ value: 'ghs_old' }, { value: 'ghs_old' }]);
  expect(expired.kind).toBe('failed');
  expect(ctx.endpoint.requests).toHaveLength(4);
});

test('it shares one mint between requests that arrive together', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');

  const results = await Promise.all([
    ctx.tokens.read(impId, secret, ctx.all),
    ctx.tokens.read(impId, secret, ctx.all),
    ctx.tokens.read(impId, secret, ctx.all),
  ]);

  expect(
    results.map((result) => (result.kind === 'token' ? result.value : result.kind)),
  ).toStrictEqual(['ghs_one', 'ghs_one', 'ghs_one']);

  expect(ctx.endpoint.requests).toHaveLength(1);
});

test('it calls GitHub for a failing key once in 30 seconds, and answers each request with GitHub’s status and message', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app', { actions: 'write' });

  await ctx.grant(impId, 'app');

  ctx.endpoint.refuse(422, 'permissions: actions is not granted');

  const first = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 29_000;

  const second = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.issue('ghs_later');

  ctx.clock.nowMs += 1000;

  const third = await ctx.tokens.read(impId, secret, ctx.all);

  const failure = {
    kind: 'failed' as const,
    status: 422,
    message: 'permissions: actions is not granted',
    error: 'HTTP 422 from GitHub',
  };

  expect([first, second]).toStrictEqual([failure, failure]);
  expect(third).toMatchObject({ kind: 'token', value: 'ghs_later' });
  expect(ctx.endpoint.requests).toHaveLength(2);
});

test.each([
  [503, 503, 'HTTP 503 from GitHub'],
  [404, 404, 'HTTP 404 from GitHub'],
])('it reports GitHub’s %s as status %s and the error %s', async (answered, status, error) => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.endpoint.refuse(answered, 'Not Found');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.endpoint.staySilent();

  const failed = await ctx.tokens.read(impId, secret, ctx.all);

  expect(failed).toMatchObject({
    kind: 'failed',
    status: null,
    error: expect.stringContaining('no answer from GitHub'),
  });
});

test.each([
  ['permissions that differ from the secret’s', { contents: 'write', metadata: 'read' }, undefined],
  ['a permission the secret did not ask for', { contents: 'read', issues: 'read' }, undefined],
  ['repositories that differ from the scope’s', undefined, ['other']],
])(
  'it treats a token with %s as a failed mint and uses none of it',
  async (_name, permissions, repositories) => {
    const ctx = await setupTest();
    const impId = await ctx.addImp('dev');
    const secret = await ctx.addApp('app', { contents: 'read' });

    await ctx.grant(impId, 'app');

    ctx.issue('ghs_wrong', ctx.hourMs, {
      ...(permissions !== undefined && { permissions }),
      ...(repositories !== undefined && { repositories }),
    });

    const result = await ctx.tokens.read(impId, secret, {
      kind: 'github-app',
      owner: 'octo-org',
      repositories: ['widgets'],
    });

    expect(result).toMatchObject({ kind: 'failed', status: null });
    expect(JSON.stringify(result)).not.toInclude('ghs_wrong');
  },
);

test('it accepts GitHub’s own read access to metadata beside the secret’s permissions', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app', { contents: 'read' });

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one', ctx.hourMs, { permissions: { contents: 'read', metadata: 'read' } });

  const minted = await ctx.tokens.read(impId, secret, ctx.all);

  expect(minted).toMatchObject({ kind: 'token' });
});

test('it records each mint’s outcome in the secret’s value file, with GitHub’s status and never its message', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.endpoint.refuse(404, 'repo secret-project is not accessible');

  await ctx.tokens.read(impId, secret, ctx.all);

  const failed = await ctx.readFile('app');

  ctx.clock.nowMs += 60_000;

  ctx.issue('ghs_one');

  await ctx.tokens.read(impId, secret, ctx.all);

  const ready = await ctx.readFile('app');

  expect(failed).toMatchObject({
    status: 'failed',
    lastMintAt: Date.UTC(2026, 0, 1),
    error: 'HTTP 404 from GitHub',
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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_SECRETTOKEN');

  await ctx.tokens.read(impId, secret, ctx.all);

  const text = await ctx.readRawFile('app');

  expect(text).not.toInclude('ghs_SECRETTOKEN');
});

test('it forgets a token only when the value is the cached one', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');
  ctx.issue('ghs_two');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');
  ctx.issue('ghs_two');
  ctx.issue('ghs_three');
  ctx.issue('ghs_four');

  await ctx.tokens.read(impId, secret, ctx.all);

  const first = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_one',
    canRetry: true,
  });

  const second = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_two',
    canRetry: true,
  });

  expect(ctx.endpoint.requests).toHaveLength(2);

  const afterRejection = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += 5 * 60_000;

  const later = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_three',
    canRetry: true,
  });

  expect([first, second, later]).toStrictEqual([true, false, true]);
  expect(afterRejection).toMatchObject({ value: 'ghs_three' });
  expect(ctx.endpoint.requests).toHaveLength(4);
});

test.each([true, false])(
  'it forgets a rejected token inside the 5 minute window too, when the request can be sent again: %p',
  async (canRetry) => {
    const ctx = await setupTest();
    const impId = await ctx.addImp('dev');
    const secret = await ctx.addApp('app');

    await ctx.grant(impId, 'app');

    ctx.issue('ghs_one');
    ctx.issue('ghs_two');
    ctx.issue('ghs_three');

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');
  ctx.endpoint.refuse(422, 'actions is not granted');

  await ctx.tokens.read(impId, secret, ctx.all);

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
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_one');
  ctx.issue('ghs_two');

  await ctx.tokens.read(impId, secret, ctx.all);

  const resend = await ctx.tokens.reject(impId, secret, ctx.all, {
    token: 'ghs_one',
    canRetry: false,
  });

  expect(resend).toBeFalse();
  expect(ctx.endpoint.requests).toHaveLength(1);

  const next = await ctx.tokens.read(impId, secret, ctx.all);

  expect(next).toMatchObject({ value: 'ghs_two' });
});

test('it keeps no token from a mint that finished after the imp lost its grant', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  network.use(
    http.post(
      'https://api.github.com/app/installations/:installationId/access_tokens',
      async () => {
        await removeCheckedGrant(ctx.db, impId, 'app', { authority: null });

        return HttpResponse.json(
          { token: 'ghs_late', expires_at: new Date(ctx.clock.nowMs + ctx.hourMs).toISOString() },
          { status: 201 },
        );
      },
      { once: true },
    ),
  );

  const result = await ctx.tokens.read(impId, secret, ctx.all);

  expect(result.kind).toBe('failed');

  const recorded = await ctx.readFile('app');

  expect(recorded).toMatchObject({ status: 'ready', lastMintAt: ctx.clock.nowMs });

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_after');

  const after = await ctx.tokens.read(impId, secret, ctx.all);

  expect(after).toMatchObject({ value: 'ghs_after' });
});

test('it keeps no token from a mint that finished after the secret was replaced', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  network.use(
    http.post(
      'https://api.github.com/app/installations/:installationId/access_tokens',
      async () => {
        const newFile = buildValueFile('app');

        ctx.files.write(newFile, SECRET_KINDS['github-app'].formatValueFile(ctx.key.privateKeyPem));

        await upsertSecret(
          ctx.db,
          {
            name: 'app',
            kind: 'github-app',
            rules: SECRET_PRESETS.github.rules,
            env: SECRET_PRESETS.github.env,
            githubApp: secret.githubApp,
            valueFile: newFile,
          },
          false,
          () => Promise.resolve(),
        );

        return HttpResponse.json(
          { token: 'ghs_late', expires_at: new Date(ctx.clock.nowMs + ctx.hourMs).toISOString() },
          { status: 201 },
        );
      },
      { once: true },
    ),
  );

  const result = await ctx.tokens.read(impId, secret, ctx.all);

  expect(result.kind).toBe('failed');
});

test('it keeps no token from a mint when the secret was replaced after GitHub answered', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_old');
  ctx.issue('ghs_new');

  ctx.hooks.beforeRecord = async () => {
    ctx.hooks.beforeRecord = null;

    await ctx.replace('app', secret);
  };

  const result = await ctx.tokens.read(impId, secret, ctx.all);

  expect(result.kind).toBe('failed');
});

test('it forgets the tokens of a secret and of grants that no longer exist', async () => {
  const ctx = await setupTest();
  const first = await ctx.addImp('one');
  const second = await ctx.addImp('two');
  const secret = await ctx.addApp('app');

  await ctx.grant(first, 'app');
  await ctx.grant(second, 'app');

  for (const token of ['ghs_a', 'ghs_b', 'ghs_c', 'ghs_d']) {
    ctx.issue(token);
  }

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

  const tested = await ctx.tokens.test(
    { clientId: 'Iv1.fakeclient', permissions: { issues: 'write' } },
    ctx.key.privateKeyPem,
  );

  expect(tested).toStrictEqual({ kind: 'ready' });
  expect(ctx.endpoint.requests).toStrictEqual([]);
});

test('it fails a test with GitHub’s status when GitHub refuses the App’s key', async () => {
  const ctx = await setupTest();

  ctx.endpoint.refuseApp(401);

  const tested = await ctx.tokens.test({ clientId: 'Iv1.fakeclient' }, ctx.key.privateKeyPem);

  expect(tested).toMatchObject({ kind: 'failed', status: 401, error: 'HTTP 401 from GitHub' });
});

test('it fails a test mint with a key that cannot sign, without calling GitHub', async () => {
  const ctx = await setupTest();
  const minted = await ctx.tokens.test({ clientId: 'Iv1.fakeclient' }, 'not a key');

  expect(minted).toMatchObject({ kind: 'failed', status: null });
  expect(ctx.endpoint.requests).toStrictEqual([]);
});

test('it fails a mint for an empty repository list without calling GitHub, which reads it as everything', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_everything');

  const result = await ctx.tokens.read(impId, secret, {
    kind: 'github-app',
    owner: 'octo-org',
    repositories: [],
  });

  expect(result).toMatchObject({ kind: 'failed', status: null });
  expect(ctx.endpoint.requests).toStrictEqual([]);
});

test('it fails a mint for an empty permission set without calling GitHub, which reads it as every permission', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_everything');

  const result = await ctx.tokens.read(
    impId,
    { ...secret, githubApp: { clientId: 'Iv1.fakeclient', permissions: {} } },
    ctx.all,
  );

  expect(result).toMatchObject({ kind: 'failed', status: null });
  expect(ctx.endpoint.requests).toStrictEqual([]);
});

test('it fails a mint for an owner the App is not installed on, naming the owner, and asks for no token', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'other-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_unwanted');

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result).toStrictEqual({
    kind: 'failed',
    status: 404,
    message:
      'the GitHub App is not installed on other-org; install it there or grant a repo it covers',
    error: 'the GitHub App is not installed on the grant’s owner',
  });

  expect(ctx.endpoint.requests).toStrictEqual([]);
});

test('it never mints in another account’s installation for a repo of the same name', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'other-org', repositories: ['widgets'] };

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_wrong_account');

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result.kind).toBe('failed');
  expect(ctx.endpoint.lookups).toStrictEqual(['users/other-org', 'orgs/other-org']);
  expect(ctx.endpoint.requests).toStrictEqual([]);
});

test('it mints for an organization the App is installed on, after the user lookup misses', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const scope: GrantScope = { kind: 'github-app', owner: 'gizmo-co', repositories: ['widgets'] };

  ctx.endpoint.install('gizmo-co', '5151', 'Organization');

  await ctx.grant(impId, 'app', scope);

  ctx.issue('ghs_org');

  const result = await ctx.tokens.read(impId, secret, scope);

  expect(result).toMatchObject({
    kind: 'token',
    value: 'ghs_org',
    repositories: [{ fullName: 'gizmo-co/widgets', id: expect.any(Number) }],
  });

  expect(ctx.endpoint.requests.map((request) => request.installationId)).toStrictEqual(['5151']);
});

test('it keeps the tokens of two owners apart, so a grant moved to another owner mints again', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  const octo: GrantScope = { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] };
  const gizmo: GrantScope = { kind: 'github-app', owner: 'gizmo-co', repositories: ['widgets'] };

  ctx.endpoint.install('gizmo-co', '5151');

  await ctx.grant(impId, 'app', octo);

  ctx.issue('ghs_octo');
  ctx.issue('ghs_gizmo');

  const first = await ctx.tokens.read(impId, secret, octo);

  await ctx.grant(impId, 'app', gizmo);

  const second = await ctx.tokens.read(impId, secret, gizmo);

  expect([first, second]).toMatchObject([
    { kind: 'token', value: 'ghs_octo', repositories: [{ fullName: 'octo-org/widgets' }] },
    { kind: 'token', value: 'ghs_gizmo', repositories: [{ fullName: 'gizmo-co/widgets' }] },
  ]);

  expect(ctx.endpoint.requests.map((request) => request.installationId)).toStrictEqual([
    '4242',
    '5151',
  ]);
});

test('it looks an owner’s installation up once, and again after a mint finds it gone', async () => {
  const ctx = await setupTest();
  const impId = await ctx.addImp('dev');
  const secret = await ctx.addApp('app');

  await ctx.grant(impId, 'app');

  ctx.issue('ghs_first');
  ctx.issue('ghs_second');

  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += ctx.hourMs;

  await ctx.tokens.read(impId, secret, ctx.all);

  ctx.endpoint.uninstall('4242');
  ctx.endpoint.install('octo-org', '4343');

  ctx.clock.nowMs += ctx.hourMs;

  const gone = await ctx.tokens.read(impId, secret, ctx.all);

  ctx.clock.nowMs += ctx.hourMs;

  ctx.issue('ghs_third');

  const found = await ctx.tokens.read(impId, secret, ctx.all);

  expect([gone.kind, found]).toMatchObject(['failed', { kind: 'token', value: 'ghs_third' }]);
  expect(ctx.endpoint.lookups).toStrictEqual(['users/octo-org', 'users/octo-org']);
});
