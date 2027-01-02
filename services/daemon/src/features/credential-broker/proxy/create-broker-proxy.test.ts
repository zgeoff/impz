import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { buildMockOAuthConfig } from '@impz/api/test-utils/build-mock-oauth-config';
import { verifyImpIdentity } from '@impz/client/identity';
import { runGitChecked, runGitCommand } from '@impz/e2e-harness/create-git-free-env';
import { startStubUpstream } from '@impz/e2e-harness/start-stub-upstream';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { listSlotLeases } from '../../../core/life/leases/list-slot-leases';
import { readImpByName } from '../../../core/rows/list-imps';
import { waitForFreeSlots } from '../../../test-utils/core/wait-for-free-slots';
import { buildStubBrokerGuest } from '../../../test-utils/features/build-stub-broker-guest';
import { collectIdentityLines } from '../../../test-utils/features/collect-identity-lines';
import { openTestBrokerTables } from '../../../test-utils/features/open-test-broker-tables';
import { sendStubBrokerRawRequest } from '../../../test-utils/features/send-stub-broker-raw-request';
import { startStubBrokerGuestBridge } from '../../../test-utils/features/start-stub-broker-guest-bridge';
import { startStubBrokerGuestSocket } from '../../../test-utils/features/start-stub-broker-guest-socket';
import { startStubBrokerHoldTarget } from '../../../test-utils/features/start-stub-broker-hold-target';
import { startStubBrokerPlainUpstream } from '../../../test-utils/features/start-stub-broker-plain-upstream';
import { startStubBrokerReplyTarget } from '../../../test-utils/features/start-stub-broker-reply-target';
import { startStubBrokerSocketUpstream } from '../../../test-utils/features/start-stub-broker-socket-upstream';
import { startStubBrokerTlsUpstream } from '../../../test-utils/features/start-stub-broker-tls-upstream';
import { startStubBrokerTunnel } from '../../../test-utils/features/start-stub-broker-tunnel';
import { buildQueryGate } from '../../../test-utils/platform/build-query-gate';
import { buildStubHeldAnswer } from '../../../test-utils/platform/build-stub-held-answer';
import { seedImpName } from '../../../test-utils/platform/seed-imp-name';
import { seedUnparsableGrantFilters } from '../../../test-utils/platform/seed-unparsable-grant-filters';
import { buildMockGithubAppKey } from '../../../test-utils/services/build-mock-github-app-key';
import { createStubBrokerTokenEndpoint } from '../../../test-utils/services/create-stub-broker-token-endpoint';
import { listGrants } from '../../../test-utils/services/list-grants';
import { readStoredSecret } from '../../../test-utils/services/read-stored-secret';
import { revokeGrant } from '../../../test-utils/services/revoke-grant';
import { seedGrant } from '../../../test-utils/services/seed-grant';
import { seedUncheckedGrant } from '../../../test-utils/services/seed-unchecked-grant';
import { buildStubDial } from '../../../test-utils/vm/build-stub-dial';
import { listAuditEntries } from '../audit/list-audit-entries';
import { loadOrCreateBrokerCa } from '../tls/broker-ca';

async function setupTest() {
  // first, so a held read lets go before impd stops
  const frontGate = buildQueryGate('secrets');
  const terminatorGate = buildQueryGate('secrets');

  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const dataDir = await mkdtemp(join(tmpdir(), 'broker-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const tunnelled: {
    method: string;
    path: string;
    authorization: string | null;
    upgrade: string | null;
  }[] = [];

  const tunnelAnswers = new Map<string, () => Response>();

  const realHost = await startStubBrokerTlsUpstream(stack, {
    directory: join(dataDir, 'real-host'),
    host: 'api.github.com',
    respond: (request: Request) => {
      const path = new URL(request.url).pathname;

      tunnelled.push({
        method: request.method,
        path,
        authorization: request.headers.get('authorization'),
        upgrade: request.headers.get('upgrade'),
      });

      const answer = tunnelAnswers.get(path);

      return answer === undefined
        ? new Response(`the real host has no answer for ${path}`, { status: 500 })
        : answer();
    },
  });

  const seen: { method: string; path: string; authorization: string | null; bodyBytes: number }[] =
    [];

  const answers = new Map<string, () => Response | Promise<Response>>();

  const mintBodies: string[] = [];
  const credentials: { authorization: string | null; apiKey: string | null }[] = [];
  const identities: { path: string; lines: string[] }[] = [];

  const upstream = await startStubBrokerTlsUpstream(stack, {
    directory: join(dataDir, 'upstream'),
    respond: async (request: Request) => {
      const body = await request.arrayBuffer();

      const path = new URL(request.url).pathname;

      if (path.endsWith('/access_tokens')) {
        mintBodies.push(new TextDecoder().decode(body));
      }

      credentials.push({
        authorization: request.headers.get('authorization'),
        apiKey: request.headers.get('x-api-key'),
      });

      identities.push({
        path,
        lines: collectIdentityLines(request.headers),
      });

      const answer = answers.get(path);

      const response =
        answer === undefined
          ? new Response(`the upstream has no answer for ${path}`, { status: 500 })
          : await answer();

      seen.push({
        method: request.method,
        path,
        authorization: request.headers.get('authorization'),
        bodyBytes: body.byteLength,
      });

      return response;
    },
  });

  const upstreamsFile = join(dataDir, 'upstreams.json');

  const tunnelPorts = new Map([[443, realHost.port]]);

  // curl checks the one-year certificates of the broker against the real clock
  const clock = { nowMs: Date.now() };
  const installedCa = join(dataDir, 'guest-bundle.pem');

  // the step of a slot's release that comes before the broker's waits for this
  const flows = { flushed: Promise.resolve() };

  const harness = await startTestImpd(stack, {
    boundaries: { egress: { flushConnections: () => flows.flushed } },
    installBundle: (_vsock, input) => writeFile(installedCa, input),
    dataDir,
    env: {
      IMP_SUBNET: '127.0.0.0/16',
      IMP_BROKER_TEST_UPSTREAMS: upstreamsFile,
      IMP_IDENTITY_ISSUER: 'imp-host-a',
    },
    brokerNow: () => clock.nowMs,
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    dialTunnel: (address, port) =>
      createConnection({ host: address, port: tunnelPorts.get(port) ?? port }),
    wrapDatabase: (db) => terminatorGate.wrap(frontGate.wrap(db)),
  });

  const proxyPort = harness.config.brokerPort;
  const caFile = join(dataDir, 'broker', 'ca', 'ca.pem');

  // the App, installed on octo-org as installation 4242
  answers.set('/app', () => Response.json({ id: 1, slug: 'fake-app' }));

  answers.set('/users/octo-org/installation', () =>
    Response.json({ id: 4242, account: { login: 'octo-org' } }),
  );

  // the upstream answers each GitHub App token request from the queue, then with a new token
  const mints: number[] = [];
  const mintAnswers: (() => Response | Promise<Response>)[] = [];

  answers.set('/app/installations/4242/access_tokens', async () => {
    mints.push(mints.length + 1);

    const queued = await mintAnswers.shift()?.();

    return (
      queued ??
      Response.json(
        {
          token: `ghs_${String(mints.length)}`,
          expires_at: new Date(clock.nowMs + 3_600_000).toISOString(),
        },
        { status: 201 },
      )
    );
  });

  return {
    stack,
    db: harness.db,
    dataDir,
    impd: harness.impd,
    clock,
    flows,
    client: harness.client,
    logs: harness.logs,
    seen,
    credentials,
    identities,
    tunnelled,
    answers,
    mints,
    mintBodies,
    mintAnswers,
    tunnelAnswers,
    frontGate,
    terminatorGate,
    upstreamsFile,
    upstreamOrigin: upstream.origin,
    upstreamCaPem: upstream.caPem,
    proxyPort,
    caFile,
    installedCa,
    createTestImage: harness.createTestImage,

    guest: buildStubBrokerGuest({ proxyPort, caFile, address: '127.0.0.2' }),

    verifyToken: async (token: string | null) =>
      verifyImpIdentity(token, {
        issuers: [await harness.client.identity.jwks()],
        audience: 'tasks.imp.internal',
        nowSeconds: Math.floor(clock.nowMs / 1000),
      }),
  };
}

test('it sends the real credential in place of the placeholder to a granted host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/user', () => new Response('from upstream'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const result = await ctx.guest.curl('https://api.github.com/user?x=1', [
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  await ctx.impd.broker.prepareGuest(imp, buildStubDial('reachable'));

  const wrongCa = join(ctx.dataDir, 'wrong-ca.pem');

  await writeFile(wrongCa, ctx.upstreamCaPem);

  const rejected = await ctx.guest.curl('https://api.github.com/user?x=1', ['--cacert', wrongCa]);

  const resumed = await ctx.guest.curl('https://api.github.com/user?x=1', [
    '--cacert',
    ctx.installedCa,
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  expect(rejected).toStrictEqual({
    code: 60,
    stdout: '',
    stderr: expect.toStartWith('curl: (60) '),
  });

  expect([result, resumed]).toStrictEqual([
    { code: 0, stdout: 'from upstream', stderr: '' },
    { code: 0, stdout: 'from upstream', stderr: '' },
  ]);

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/user', authorization: 'Bearer ghp_real', bodyBytes: 0 },
    { method: 'GET', path: '/user', authorization: 'Bearer ghp_real', bodyBytes: 0 },
  ]);
});

test.each([
  [{ preset: 'github' }, 'api.github.com', { authorization: 'Bearer ghp_real', apiKey: null }],
  [
    { preset: 'github' },
    'github.com',
    { authorization: 'Basic eC1hY2Nlc3MtdG9rZW46Z2hwX3JlYWw=', apiKey: null },
  ],
  [{ preset: 'github' }, 'uploads.github.com', { authorization: 'Bearer ghp_real', apiKey: null }],
  [{ preset: 'anthropic' }, 'api.anthropic.com', { authorization: null, apiKey: 'ghp_real' }],
  [{ preset: 'npm' }, 'registry.npmjs.org', { authorization: 'Bearer ghp_real', apiKey: null }],
  [{ kind: 'github' }, 'api.github.com', { authorization: 'Bearer ghp_real', apiKey: null }],
  [
    { kind: 'github' },
    'github.com',
    { authorization: 'Basic eC1hY2Nlc3MtdG9rZW46Z2hwX3JlYWw=', apiKey: null },
  ],
  [{ kind: 'anthropic' }, 'api.anthropic.com', { authorization: null, apiKey: 'ghp_real' }],
  [{ kind: 'npm' }, 'registry.npmjs.org', { authorization: 'Bearer ghp_real', apiKey: null }],
] as const)(
  'it sends the credential of %o to %s as the preset says',
  async (binding, host, sent) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await writeFile(
      ctx.upstreamsFile,
      JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { [host]: ctx.upstreamOrigin } }),
    );

    ctx.answers.set('/thing', () => new Response('from upstream'));

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.impd.secrets.addSecret({ name: 'cred', value: 'ghp_real', ...binding });

    await seedGrant(ctx.impd, 'dev', 'cred');

    const result = await ctx.guest.curl(`https://${host}/thing`);

    expect(result).toStrictEqual({ code: 0, stdout: 'from upstream', stderr: '' });
    expect(ctx.credentials).toStrictEqual([sent]);
  },
);

test('it records an audit row for a forwarded request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/user', () => new Response('from upstream'));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  await ctx.guest.curl('https://api.github.com/user?x=1');

  const audit: unknown = await waitFor(async () => {
    const rows = await ctx.client.audit.list({ name: dev.name });

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(audit).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      secret: 'gh',
      method: 'GET',
      host: 'api.github.com',
      path: '/user',
      status: 200,
      requestBytes: 0,
      responseBytes: 'from upstream'.length,
      durationMs: expect.toBeNumber(),
    },
  ]);
});

test('it records a request to a host the imp used before under the project and labels the imp has now', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/earlier', () => new Response('from upstream'));
  ctx.answers.set('/later', () => new Response('from upstream'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  await ctx.guest.curl('https://api.github.com/earlier');
  await ctx.client.imps.update({ name: 'dev', project: 'garden', labels: { tier: 'web' } });
  await ctx.guest.curl('https://api.github.com/later');

  await waitFor(async () => {
    const rows = await ctx.client.audit.list({});

    expect(rows).toHaveLength(2);
  });

  const storage = await openTestBrokerTables(ctx.db);

  const matching = await listAuditEntries(storage, {
    impID: null,
    limit: 10,
    isVisible: (imp) => imp.project === 'garden' && imp.labels['tier'] === 'web',
  });

  expect(matching.map((row) => [row.path, row.status])).toStrictEqual([['/later', 200]]);
});

test('it records a websocket to a host the imp used before under the project the imp has now', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  await ctx.guest.curl('https://realtime.example.com/earlier');
  await ctx.client.imps.update({ name: 'dev', project: 'garden' });

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/later', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  await waitFor(async () => {
    const rows = await ctx.client.audit.list({});

    expect(rows).toHaveLength(2);
  });

  const storage = await openTestBrokerTables(ctx.db);

  const inGarden = await listAuditEntries(storage, {
    impID: null,
    limit: 10,
    isVisible: (imp) => imp.project === 'garden',
  });

  expect(inGarden.map((row) => [row.path, row.status])).toStrictEqual([['/later', 101]]);
});

test('it records the audit row of a request that ends after its imp was destroyed, with no byte of the response delivered', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const held = buildStubHeldAnswer();

  ctx.answers.set('/slow', held.answer);

  const request = ctx.guest.curl('https://api.github.com/slow');

  await held.arrived;

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp, 'the imp exists');

  const destroy = ctx.client.imps.remove({ name: 'dev' });

  await destroy;

  // the broker cuts the guest's connection before the slot is free, so the response has no one to
  // go to
  await waitForFreeSlots(ctx.db);

  held.release(new Response('from upstream'));

  await request;

  const audit: unknown = await waitFor(async () => {
    const rows = await ctx.client.audit.list({});

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(audit).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      secret: 'gh',
      method: 'GET',
      host: 'api.github.com',
      path: '/slow',
      status: 200,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
    },
  ]);

  expect(ctx.logs).not.toContainEqual(expect.toInclude('audit write failed'));
});

test('it streams a large upload through and counts its bytes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/upload', () => new Response('from upstream'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const body = join(ctx.dataDir, 'pack');

  await writeFile(body, Buffer.alloc(3 * 1024 * 1024 + 17, 7));

  await ctx.guest.curl('https://api.github.com/upload', ['--data-binary', `@${body}`]);

  const audit = await waitFor(async () => {
    const rows = await ctx.client.audit.list({});

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(ctx.seen.map((entry) => entry.bodyBytes)).toStrictEqual([3 * 1024 * 1024 + 17]);
  expect(audit.map((row) => row.requestBytes)).toStrictEqual([3 * 1024 * 1024 + 17]);
});

test('it pushes a git pack over 1 MB through the broker with Basic auth', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubUpstream('127.0.0.1', 'ghp_real');

  ctx.stack.defer(() => upstream.stop());

  const repo = await upstream.createRepo('octo/kettle.git');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'github.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const work = join(ctx.dataDir, 'work');

  await runGitChecked(['git', 'init', '-q', '-b', 'main', work]);

  // random bytes do not compress, so the pack stays over git's 1 MiB post buffer
  await writeFile(join(work, 'kettle.bin'), randomBytes(2 * 1024 * 1024));
  await runGitChecked(['git', '-C', work, 'add', 'kettle.bin']);

  await runGitChecked([
    'git',
    '-C',
    work,
    '-c',
    'user.name=Teapot',
    '-c',
    'user.email=teapot@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'add a kettle',
  ]);

  const pushed = await runGitCommand(
    [
      'git',
      '-C',
      work,
      '-c',
      `http.proxy=${bridge.proxyURL}`,
      '-c',
      'credential.helper=',
      'push',
      '-q',
      'https://github.com/octo/kettle.git',
      'main',
    ],
    {
      env: {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',

        // git reads this one over http.sslCAInfo, so a host that sets it would name its own CA
        GIT_SSL_CAINFO: ctx.caFile,
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  );

  expect(pushed).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });

  const local = await runGitChecked(['git', '-C', work, 'rev-parse', 'main']);
  const landed = await runGitChecked(['git', '-C', repo, 'rev-parse', 'main']);

  expect(landed).toBe(local);

  const authorization = 'Basic eC1hY2Nlc3MtdG9rZW46Z2hwX3JlYWw=';

  expect(upstream.seen).toStrictEqual([
    { method: 'GET', path: '/octo/kettle.git/info/refs', authorization },
    { method: 'POST', path: '/octo/kettle.git/git-receive-pack', authorization },
    { method: 'POST', path: '/octo/kettle.git/git-receive-pack', authorization },
  ]);

  const audit = await waitFor(
    async () => {
      const rows = await ctx.client.audit.list({});

      expect(rows).toHaveLength(3);

      return rows;
    },
    { timeoutMs: 2000 },
  );

  const sent = {
    at: expect.toBeValidDate(),
    imp: 'dev',
    secret: 'gh',
    host: 'github.com',
    status: 200,
    responseBytes: expect.toBeNumber(),
    durationMs: expect.toBeNumber(),
  };

  // git probes with a small POST before it sends a large pack
  expect(audit).toIncludeSameMembers([
    { ...sent, method: 'GET', path: '/octo/kettle.git/info/refs', requestBytes: 0 },
    { ...sent, method: 'POST', path: '/octo/kettle.git/git-receive-pack', requestBytes: 4 },
    {
      ...sent,
      method: 'POST',
      path: '/octo/kettle.git/git-receive-pack',
      requestBytes: expect.toBeWithin(1024 * 1024, 3 * 1024 * 1024),
    },
  ]);
});

test('it tunnels an ungranted host, whose real certificate the guest does not trust', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.guest.curl('https://api.github.com/user');

  expect(result).toStrictEqual({ code: 60, stdout: '', stderr: expect.toStartWith('curl: (60) ') });
  expect(ctx.tunnelled).toStrictEqual([]);
  expect(ctx.seen).toStrictEqual([]);
});

test('it adds no credential to an ungranted host the guest reaches past the certificate', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.tunnelAnswers.set('/user', () => new Response('from the real host'));

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.guest.curl('https://api.github.com/user', [
    '-k',
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'from the real host', stderr: '' });

  expect(ctx.tunnelled).toStrictEqual([
    {
      method: 'GET',
      path: '/user',
      authorization: 'Bearer imp-broker-placeholder',
      upgrade: null,
    },
  ]);

  expect(ctx.seen).toStrictEqual([]);
});

test('it tunnels a websocket upgrade to an ungranted host as sent, with no credential', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  ctx.tunnelAnswers.set('/socket', () => new Response('from the real host'));

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.guest.curl('https://api.github.com/socket', [
    '-k',
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
    '-H',
    'Connection: Upgrade',
    '-H',
    'Upgrade: websocket',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'from the real host', stderr: '' });

  expect(ctx.tunnelled).toStrictEqual([
    {
      method: 'GET',
      path: '/socket',
      authorization: 'Bearer imp-broker-placeholder',
      upgrade: 'websocket',
    },
  ]);

  expect(ctx.seen).toStrictEqual([]);
});

test('it dials the checked address for a plain tunnel under an open policy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.guest.curl(`http://plain.test:${String(target.port)}/`, [
    '--proxytunnel',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'tunnel', stderr: '' });
});

test('it relays the guest’s bytes to the tunnel target', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.guest.curl(`http://plain.test:${String(target.port)}/hello`, ['--proxytunnel']);

  // curl adds its own headers after the Host line
  expect(target.received).toStrictEqual([
    expect.toStartWith(`GET /hello HTTP/1.1\r\nHost: plain.test:${String(target.port)}\r\n`),
  ]);
});

test('it tunnels to a host a box policy lists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['plain.test'] },
  });

  const result = await ctx.guest.curl(`http://plain.test:${String(target.port)}/`, [
    '--proxytunnel',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'tunnel', stderr: '' });
});

test('it refuses a tunnel to a host a box policy does not list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['other.test'] },
  });

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.proxyPort,
    address: '127.0.0.2',
  });

  guest.write(
    `CONNECT plain.test:${String(target.port)} HTTP/1.1\r\nHost: plain.test:${String(target.port)}\r\n\r\n`,
  );

  const reply = await guest.reply;

  expect(reply).toBe(
    'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: 63\r\n' +
      "connection: close\r\n\r\negress to plain.test is not allowed by the imp's egress policy\n",
  );
});

test('it audits a tunnel the egress policy refuses, with the imp, the host and the reason', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['other.test'] },
  });

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.proxyPort,
    address: '127.0.0.2',
  });

  guest.write(`CONNECT plain.test:${String(target.port)} HTTP/1.1\r\n\r\n`);

  await guest.reply;

  const audit: unknown = await waitFor(async () => {
    const entries = await ctx.client.audit.refused({ name: 'dev' });

    expect(entries).toHaveLength(1);

    return entries;
  });

  expect(audit).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      method: 'CONNECT',
      host: 'plain.test',
      path: null,
      status: 403,
      durationMs: expect.toBeNumber(),
      reason: 'egress-policy',
      detail: null,
    },
  ]);
});

test('it keeps no credential, header, query or body in the audit row of a refused request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  const dev = await createReadyImp(ctx.client, { name: 'dev', labels: { tier: 'web' } });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const result = await ctx.guest.curl('https://api.github.com/repos/x?token=query-secret', [
    '-X',
    'POST',
    '--data',
    'body-secret',
    '-H',
    'Host: evil.test',
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  const rows: unknown = await waitFor(async () => {
    const written = await ctx.db.selectFrom('broker_audit').selectAll().execute();

    expect(written).toHaveLength(1);

    return written;
  });

  expect(result.stdout).toBe('this connection is for api.github.com\n');
  expect(ctx.seen).toStrictEqual([]);

  expect(rows).toStrictEqual([
    {
      id: expect.toBeNumber(),
      imp_id: dev.id,
      imp_name: 'dev',
      imp_project: null,
      imp_owner_iss: expect.toStartWith('host:'),
      imp_owner_sub: 'token:root',
      imp_labels: '{"tier":"web"}',
      secret_name: null,
      at: expect.toBeNumber(),
      method: 'POST',
      host: 'api.github.com',
      path: '/repos/x',
      status: 421,
      request_bytes: 0,
      response_bytes: 0,
      duration_ms: expect.toBeNumber(),
      reason: 'wrong-host',
      detail: null,
    },
  ]);

  expect(
    ['ghp_real', 'imp-broker-placeholder', 'query-secret', 'body-secret', 'evil.test'].filter(
      (secret) => JSON.stringify(rows).includes(secret),
    ),
  ).toStrictEqual([]);
});

test('it refuses every tunnel under a closed egress policy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.proxyPort,
    address: '127.0.0.2',
  });

  guest.write(
    `CONNECT plain.test:${String(target.port)} HTTP/1.1\r\nHost: plain.test:${String(target.port)}\r\n\r\n`,
  );

  const reply = await guest.reply;

  expect(reply).toBe(
    'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: 63\r\n' +
      "connection: close\r\n\r\negress to plain.test is not allowed by the imp's egress policy\n",
  );
});

test('it ends the open tunnels a tighter policy denies, and keeps the rest', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerHoldTarget(ctx.stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['keep.test', 'drop.test'] },
  });

  const keep = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `keep.test:${String(target.port)}`,
  });

  const drop = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `drop.test:${String(target.port)}`,
  });

  keep.sendHead();
  drop.sendHead();

  await Promise.all([keep.established, drop.established]);

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['keep.test'] },
  });

  await drop.closed;

  expect(keep.isOpen()).toBeTrue();
});

test('it gives no tunnel to a connection opened under an open policy once a tighter one is set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const early = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: 'late.test:9',
  });

  await ctx.client.imps.setPolicy({ name: 'dev', policy: { mode: 'none', allow: [] } });

  early.sendHead();

  await expect(early.established).rejects.toThrow('HTTP/1.1 403 Forbidden');
});

test('it refuses a late CONNECT to a host that a narrower box allow-list dropped after the connection opened', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerHoldTarget(ctx.stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['keep.test', 'drop.test'] },
  });

  const late = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `drop.test:${String(target.port)}`,
  });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['keep.test'] },
  });

  late.sendHead();

  await expect(late.established).rejects.toThrow(
    "egress to drop.test is not allowed by the imp's egress policy",
  );
});

test('it closes the connection of a guest on another imp’s gateway without a reply', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const other = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.proxyPort,
    address: '127.0.0.6',
  });

  other.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n');

  const reply = await other.reply;

  expect(reply).toBe('');
});

test('it refuses a proxy request that is not a CONNECT', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const result = await ctx.guest.curl('http://api.github.com/user');

  expect(result).toStrictEqual({ code: 0, stdout: 'only CONNECT is served\n', stderr: '' });
  expect(ctx.seen).toStrictEqual([]);
});

test('it stops sending the credential as soon as the grant is revoked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/a', () => new Response('from upstream'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  await ctx.guest.curl('https://api.github.com/a');

  await revokeGrant(ctx.impd, 'dev', 'gh');

  const result = await ctx.guest.curl('https://api.github.com/b');

  expect(result.code).toBe(60);
  expect(ctx.tunnelled).toStrictEqual([]);
  expect(ctx.seen.map((entry) => entry.path)).toStrictEqual(['/a']);
});

test('it passes a 204 through without a body', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  ctx.answers.set('/none', () => new Response(null, { status: 204 }));

  const result = await ctx.guest.curl('https://api.github.com/none', [
    '-w',
    '%{http_code} %{size_download}',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: '204 0', stderr: '' });
});

test('it passes a 304 through without a body', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  ctx.answers.set('/same', () => new Response(null, { status: 304 }));

  const result = await ctx.guest.curl('https://api.github.com/same', [
    '-w',
    '%{http_code} %{size_download}',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: '304 0', stderr: '' });
});

test('it passes a redirect through without following it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  ctx.answers.set(
    '/moved',
    () =>
      new Response(null, { status: 302, headers: { location: 'https://objects.example.com/x' } }),
  );

  const result = await ctx.guest.curl('https://api.github.com/moved', [
    '-w',
    '%{http_code} %{redirect_url}',
  ]);

  expect(result).toStrictEqual({
    code: 0,
    stdout: '302 https://objects.example.com/x',
    stderr: '',
  });

  expect(ctx.seen.map((entry) => entry.path)).toStrictEqual(['/moved']);
});

test('it gives no credential to the next request on a connection whose grant is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  ctx.answers.set('/a', async () => {
    // from the database alone, so that no pass of the broker closes the connection first
    await revokeGrant({ db: ctx.db }, 'dev', 'gh');

    return new Response('from upstream');
  });

  const result = await ctx.guest.curl('https://api.github.com/b', [
    '-w',
    ' %{http_code} %{num_connects}\n',
    'https://api.github.com/a',
  ]);

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'from upstream 200 1\nno credential is granted for api.github.com\n 403 0\n',
    stderr: '',
  });

  expect(ctx.seen.map((entry) => entry.path)).toStrictEqual(['/a']);
});

test('it lets the request under way finish on a revoke, and the next gets no credential', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const revoke = { done: Promise.resolve() };

  ctx.answers.set('/a', async () => {
    revoke.done = revokeGrant(ctx.impd, 'dev', 'gh');

    await waitFor(async () => {
      const grants = await listGrants(ctx.impd, 'dev');

      expect(grants).toStrictEqual([]);
    });

    return new Response('from upstream');
  });

  const result = await ctx.guest.curl('https://api.github.com/b', [
    '-w',
    ' %{http_code} %{num_connects}\n',
    'https://api.github.com/a',
  ]);

  await revoke.done;

  // curl exits 60 when it cannot verify the peer's certificate
  expect(result).toStrictEqual({
    code: 60,
    stdout: 'from upstream 200 1\n 000 1\n',
    stderr: expect.toStartWith('curl: (60) '),
  });

  expect(ctx.seen.map((entry) => entry.path)).toStrictEqual(['/a']);
  expect(ctx.tunnelled).toStrictEqual([]);
});

test('it closes the connection of a revoked grant though another imp has a filter that cannot be read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const other = await createReadyImp(ctx.client, { name: 'other' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');
  await seedGrant(ctx.impd, 'other', 'gh');
  await seedUnparsableGrantFilters(ctx, other.id);

  const revoke = { done: Promise.resolve() };

  ctx.answers.set('/a', async () => {
    revoke.done = revokeGrant(ctx.impd, 'dev', 'gh');

    await waitFor(async () => {
      const grants = await listGrants(ctx.impd, 'dev');

      expect(grants).toStrictEqual([]);
    });

    return new Response('from upstream');
  });

  const result = await ctx.guest.curl('https://api.github.com/b', [
    '-w',
    ' %{http_code} %{num_connects}\n',
    'https://api.github.com/a',
  ]);

  await revoke.done;

  // a second connection, whose certificate curl can't verify (exit 60), since the first one closed
  expect(result).toStrictEqual({
    code: 60,
    stdout: 'from upstream 200 1\n 000 1\n',
    stderr: expect.toStartWith('curl: (60) '),
  });
});

test('it never sends a rebound value to the host the secret had before', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'api',
    kind: 'custom',
    value: 'old-value',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'api');

  ctx.frontGate.arm();

  const request = ctx.guest.curl('https://api.github.com/x');

  await ctx.frontGate.reached;

  ctx.terminatorGate.arm();
  ctx.frontGate.release();

  await ctx.terminatorGate.reached;

  const replaced = ctx.impd.secrets.addSecret({
    name: 'api',
    kind: 'custom',
    value: 'new-value',
    rules: [buildMockBrokerRule({ host: 'other.example.com' })],
    replace: true,
    rebind: true,
  });

  await waitFor(async () => {
    const secret = await readStoredSecret(ctx.db, 'api');
    const files = await readdir(join(ctx.dataDir, 'secrets'));

    expect(secret?.rules[0]?.host).toBe('other.example.com');
    expect(files).toHaveLength(1);
  });

  ctx.terminatorGate.release();

  const [result] = await Promise.all([request, replaced]);

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'no credential is granted for api.github.com\n',
    stderr: '',
  });

  expect(ctx.seen).toStrictEqual([]);
});

test('it sends no credential for a grant whose value file is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'api',
    kind: 'custom',
    value: 'old-value',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'api');

  const secret = await readStoredSecret(ctx.db, 'api');

  invariant(secret);

  await rm(join(ctx.dataDir, 'secrets', secret.valueFile));

  const result = await ctx.guest.curl('https://api.github.com/x');

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'no credential is granted for api.github.com\n',
    stderr: '',
  });

  expect(ctx.seen).toStrictEqual([]);
});

test('it sends the rotated value on the next request, with the grant kept', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/one', () => new Response('from upstream'));
  ctx.answers.set('/two', () => new Response('from upstream'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  await ctx.guest.curl('https://api.github.com/one');

  await ctx.impd.secrets.addSecret({
    name: 'gh',
    kind: 'github',
    value: 'ghp_rotated',
    replace: true,
  });

  const result = await ctx.guest.curl('https://api.github.com/two');

  expect(result.code).toBe(0);

  expect(ctx.seen.map((entry) => `${entry.path} ${String(entry.authorization)}`)).toStrictEqual([
    '/one Bearer ghp_real',
    '/two Bearer ghp_rotated',
  ]);
});

test('it sends the request of a host with no public name to its rule’s upstream', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const received: { authorization: string | null; url: string }[] = [];

  network.use(
    http.get('http://svc-upstream.test:18081/v1/ping', (info) => {
      received.push({
        authorization: info.request.headers.get('authorization'),
        url: info.request.url,
      });

      return HttpResponse.text('from the rule upstream');
    }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'op',
    kind: 'custom',
    value: 'real-token',
    rules: [
      buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://svc-upstream.test:18081' }),
    ],
  });

  await seedGrant(ctx.impd, 'dev', 'op');

  const result = await ctx.guest.curl('https://svc.imp.internal/v1/ping', [
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'from the rule upstream', stderr: '' });

  expect(received).toStrictEqual([
    { authorization: 'Bearer real-token', url: 'http://svc-upstream.test:18081/v1/ping' },
  ]);

  expect(ctx.seen).toStrictEqual([]);
});

test('it gives a rule’s upstream its own authority as the Host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const hosts: (string | null)[] = [];

  const upstream = startStubBrokerPlainUpstream(ctx.stack, (request) => {
    hosts.push(request.headers.get('host'));

    return new Response('from the rule upstream');
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'op',
    kind: 'custom',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'svc.imp.internal', upstream: upstream.origin })],
  });

  await seedGrant(ctx.impd, 'dev', 'op');

  await ctx.guest.curl('https://svc.imp.internal/v1/ping');

  expect(hosts).toStrictEqual([`127.0.0.1:${String(upstream.port)}`]);
});

test('it audits a request sent to a rule’s upstream under the guest’s host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  network.use(
    http.get('http://svc-upstream.test:18081/v1/ping', () =>
      HttpResponse.text('from the rule upstream'),
    ),
  );

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'op',
    kind: 'custom',
    value: 'real-token',
    rules: [
      buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://svc-upstream.test:18081' }),
    ],
  });

  await seedGrant(ctx.impd, 'dev', 'op');

  await ctx.guest.curl('https://svc.imp.internal/v1/ping');

  const audit = await waitFor(async () => {
    const rows = await ctx.client.audit.list({ name: dev.name });

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(audit.map((row) => [row.secret, row.host, row.path])).toStrictEqual([
    ['op', 'svc.imp.internal', '/v1/ping'],
  ]);
});

test('it sends the next request to the host’s own origin once a rebind drops the upstream', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const received: string[] = [];

  network.use(
    http.get('http://svc-upstream.test:18081/v1/ping', () =>
      HttpResponse.text('from the rule upstream'),
    ),
    http.get('https://svc.imp.internal/v1/ping', (info) => {
      received.push(info.request.headers.get('authorization') ?? '');

      return HttpResponse.text('from the host itself');
    }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'op',
    kind: 'custom',
    value: 'real-token',
    rules: [
      buildMockBrokerRule({ host: 'svc.imp.internal', upstream: 'http://svc-upstream.test:18081' }),
    ],
  });

  await seedGrant(ctx.impd, 'dev', 'op');

  await ctx.guest.curl('https://svc.imp.internal/v1/ping');

  await ctx.impd.secrets.addSecret({
    name: 'op',
    kind: 'custom',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'svc.imp.internal' })],
    replace: true,
    rebind: true,
  });

  await seedGrant(ctx.impd, 'dev', 'op');

  const result = await ctx.guest.curl('https://svc.imp.internal/v1/ping');

  expect(result).toStrictEqual({ code: 0, stdout: 'from the host itself', stderr: '' });
  expect(received).toStrictEqual(['Bearer real-token']);
});

test('it refuses a test upstream whose certificate the file’s CA did not sign', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const otherCa = await loadOrCreateBrokerCa(join(ctx.dataDir, 'other-ca'), Date.now);

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: otherCa.certPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  const result = await ctx.guest.curl('https://api.github.com/user');

  expect(result).toStrictEqual({ code: 0, stdout: 'could not reach api.github.com\n', stderr: '' });
  expect(ctx.seen).toStrictEqual([]);
});

test('it sends the real credential with a request inside the grant’s filter', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/repos/a/b/issues', () => new Response('the issues'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] },
  });

  const result = await ctx.guest.curl('https://api.github.com/repos/a/b/issues?state=open', [
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'the issues', stderr: '' });

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/repos/a/b/issues', authorization: 'Bearer ghp_real', bodyBytes: 0 },
  ]);
});

test('it refuses a method outside the grant’s filter and audits it with the reason', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] },
  });

  const result = await ctx.guest.curl('https://api.github.com/repos/a/b/issues', [
    '-X',
    'POST',
    '--data',
    'body-secret',
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  const audit: unknown = await waitFor(async () => {
    const entries = await ctx.client.audit.refused({ name: 'dev' });

    expect(entries).toHaveLength(1);

    return entries;
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'the grant for api.github.com does not cover POST /repos/a/b/issues\n',
    stderr: '',
  });

  expect(ctx.seen).toStrictEqual([]);

  expect(audit).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      method: 'POST',
      host: 'api.github.com',
      path: '/repos/a/b/issues',
      status: 403,
      durationMs: expect.toBeNumber(),
      reason: 'outside-filter',
      detail: null,
    },
  ]);
});

test('it refuses a path outside the grant’s filter and audits it with the reason', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] },
  });

  const result = await ctx.guest.curl('https://api.github.com/repos/a/b/collaborators?x=1', [
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  const audit: unknown = await waitFor(async () => {
    const entries = await ctx.client.audit.refused({ name: 'dev' });

    expect(entries).toHaveLength(1);

    return entries;
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'the grant for api.github.com does not cover GET /repos/a/b/collaborators\n',
    stderr: '',
  });

  expect(ctx.seen).toStrictEqual([]);

  expect(audit).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      method: 'GET',
      host: 'api.github.com',
      path: '/repos/a/b/collaborators',
      status: 403,
      durationMs: expect.toBeNumber(),
      reason: 'outside-filter',
      detail: null,
    },
  ]);
});

test('it applies a filter given to an existing grant from the next request on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/user', () => new Response('from upstream'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.guest.curl('https://api.github.com/user');
  await ctx.client.grants.add({ name: 'dev', secret: 'gh', filter: { paths: ['/repos/**'] } });

  const result = await ctx.guest.curl('https://api.github.com/user');

  expect(result.stdout).toBe('the grant for api.github.com does not cover GET /user\n');

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/user', authorization: 'Bearer ghp_real', bodyBytes: 0 },
  ]);
});

test('it sends the current access token to the granted host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.example.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/v1', () => new Response('from the api'));

  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);

  endpoint.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    expires_in: 3600,
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await seedGrant(ctx.impd, 'dev', 'codex');

  const result = await ctx.guest.curl('https://api.example.com/v1', [
    '-H',
    'Authorization: Bearer imp-broker-placeholder',
  ]);

  expect(result).toStrictEqual({ code: 0, stdout: 'from the api', stderr: '' });

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/v1', authorization: 'Bearer fake-access-1', bodyBytes: 0 },
  ]);
});

test('it sends the new access token after a refresh that used the rotated refresh token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.example.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/v2', () => new Response('from the api'));

  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);

  endpoint.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    expires_in: 3600,
  });

  endpoint.issue('fake-refresh-1', {
    access_token: 'fake-access-2',
    refresh_token: 'fake-refresh-2',
    expires_in: 3600,
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await seedGrant(ctx.impd, 'dev', 'codex');

  const first = await ctx.guest.curl('https://api.example.com/v2');

  await ctx.client.secrets.refresh({ name: 'codex' });

  const second = await ctx.guest.curl('https://api.example.com/v2');

  expect([first, second]).toStrictEqual([
    { code: 0, stdout: 'from the api', stderr: '' },
    { code: 0, stdout: 'from the api', stderr: '' },
  ]);

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/v2', authorization: 'Bearer fake-access-1', bodyBytes: 0 },
    { method: 'GET', path: '/v2', authorization: 'Bearer fake-access-2', bodyBytes: 0 },
  ]);

  expect(endpoint.requests.map((request) => request.refreshToken)).toStrictEqual([
    'fake-refresh-0',
    'fake-refresh-1',
  ]);
});

test('it refreshes an access token the granted host revoked and sends the request again with the new one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.example.com': ctx.upstreamOrigin } }),
  );

  const statuses = buildStubAnswerQueue([401, 200]);

  ctx.answers.set('/v1', () => new Response('from the api', { status: statuses.next() }));

  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);

  endpoint.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    expires_in: 240 * 3600,
  });

  endpoint.issue('fake-refresh-1', {
    access_token: 'fake-access-2',
    refresh_token: 'fake-refresh-2',
    expires_in: 240 * 3600,
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await seedGrant(ctx.impd, 'dev', 'codex');

  ctx.clock.nowMs += 24 * 3_600_000;

  const result = await ctx.guest.curl('https://api.example.com/v1');

  expect(result).toStrictEqual({ code: 0, stdout: 'from the api', stderr: '' });

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/v1', authorization: 'Bearer fake-access-1', bodyBytes: 0 },
    { method: 'GET', path: '/v1', authorization: 'Bearer fake-access-2', bodyBytes: 0 },
  ]);
});

test('it gives no credential for a secret with no access token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.example.com': ctx.upstreamOrigin } }),
  );

  network.use(createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token').handler);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await seedGrant(ctx.impd, 'dev', 'codex');

  const result = await ctx.guest.curl('https://api.example.com/v1', ['-w', '%{http_code}']);

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'no credential is granted for api.example.com\n403',
    stderr: '',
  });

  expect(ctx.seen).toStrictEqual([]);
});

test.each([
  ['api.github.com', 'Bearer ghs_fake'],
  ['uploads.github.com', 'Bearer ghs_fake'],
  ['github.com', 'Basic eC1hY2Nlc3MtdG9rZW46Z2hzX2Zha2U='],
] as const)(
  'it sends a github-app secret’s installation token to %s as the github preset says',
  async (host, authorization) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await writeFile(
      ctx.upstreamsFile,
      JSON.stringify({
        ca: ctx.upstreamCaPem,
        upstreams: { 'api.github.com': ctx.upstreamOrigin, [host]: ctx.upstreamOrigin },
      }),
    );

    ctx.answers.set('/app/installations/4242/access_tokens', () =>
      Response.json(
        { token: 'ghs_fake', expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString() },
        { status: 201 },
      ),
    );

    ctx.answers.set('/thing', () => new Response('from upstream'));

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.impd.secrets.addSecret({
      name: 'app',
      kind: 'github-app',
      value: buildMockGithubAppKey().privateKeyPem,
      githubApp: { clientID: 'Iv1.fakeclient' },
    });

    await seedGrant(ctx.impd, 'dev', 'app', {
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    });

    const result = await ctx.guest.curl(`https://${host}/thing`);

    expect(result).toStrictEqual({ code: 0, stdout: 'from upstream', stderr: '' });

    expect(ctx.seen.filter((entry) => entry.path === '/thing')).toStrictEqual([
      { method: 'GET', path: '/thing', authorization, bodyBytes: 0 },
    ]);
  },
);

test.each([
  ['GET', '/octo/repo.git/info/refs?service=git-upload-pack', '/octo/repo.git/info/refs', []],
  ['POST', '/octo/repo.git/git-upload-pack', '/octo/repo.git/git-upload-pack', ['--data', 'want']],
] as const)(
  'it sends a github-app secret’s installation token on git smart-HTTP %s %s',
  async (method, target, path, extra) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await writeFile(
      ctx.upstreamsFile,
      JSON.stringify({
        ca: ctx.upstreamCaPem,
        upstreams: { 'api.github.com': ctx.upstreamOrigin, 'github.com': ctx.upstreamOrigin },
      }),
    );

    ctx.answers.set('/app/installations/4242/access_tokens', () =>
      Response.json(
        { token: 'ghs_fake', expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString() },
        { status: 201 },
      ),
    );

    ctx.answers.set(path, () => new Response('from git'));

    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.impd.secrets.addSecret({
      name: 'app',
      kind: 'github-app',
      value: buildMockGithubAppKey().privateKeyPem,
      githubApp: { clientID: 'Iv1.fakeclient' },
    });

    await seedGrant(ctx.impd, 'dev', 'app', {
      scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
    });

    const result = await ctx.guest.curl(`https://github.com${target}`, ['-X', method, ...extra]);

    expect(result).toStrictEqual({ code: 0, stdout: 'from git', stderr: '' });

    expect(ctx.seen.filter((entry) => entry.path === path)).toStrictEqual([
      {
        method,
        path,
        authorization: 'Basic eC1hY2Nlc3MtdG9rZW46Z2hzX2Zha2U=',
        bodyBytes: method === 'POST' ? 4 : 0,
      },
    ]);
  },
);

test('it holds a github-app secret to its grant’s filter, sending the token inside it and refusing outside it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/app/installations/4242/access_tokens', () =>
    Response.json(
      { token: 'ghs_fake', expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString() },
      { status: 201 },
    ),
  );

  ctx.answers.set('/repos/a/b/issues', () => new Response('the issues'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] },
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const allowed = await ctx.guest.curl('https://api.github.com/repos/a/b/issues');
  const refused = await ctx.guest.curl('https://api.github.com/repos/a/b/collaborators');

  expect(allowed).toStrictEqual({ code: 0, stdout: 'the issues', stderr: '' });

  expect(refused.stdout).toBe(
    'the grant for api.github.com does not cover GET /repos/a/b/collaborators\n',
  );

  expect(ctx.seen.filter((entry) => entry.path.startsWith('/repos'))).toStrictEqual([
    { method: 'GET', path: '/repos/a/b/issues', authorization: 'Bearer ghs_fake', bodyBytes: 0 },
  ]);
});

test('it mints a token for the repos of the grant’s scope only, and sends it on a request to one of them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/repos/octo-org/widgets/pulls', () => new Response('the pulls'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  ctx.mintAnswers.push(() =>
    Response.json(
      {
        token: 'ghs_widgets',
        expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString(),
        repositories: [{ name: 'widgets', full_name: 'octo-org/widgets', id: 11 }],
      },
      { status: 201 },
    ),
  );

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const result = await ctx.guest.curl('https://api.github.com/repos/octo-org/widgets/pulls');

  expect(result).toStrictEqual({ code: 0, stdout: 'the pulls', stderr: '' });
  expect(ctx.mintBodies).toStrictEqual(['{"repositories":["widgets"]}']);

  expect(ctx.seen.filter((entry) => entry.path.startsWith('/repos'))).toStrictEqual([
    {
      method: 'GET',
      path: '/repos/octo-org/widgets/pulls',
      authorization: 'Bearer ghs_widgets',
      bodyBytes: 0,
    },
  ]);
});

test('it records no key, JWT or token in the audit of a request sent with a github-app token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/app/installations/4242/access_tokens', () =>
    Response.json(
      { token: 'ghs_fake', expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString() },
      { status: 201 },
    ),
  );

  ctx.answers.set('/user', () => new Response('from upstream'));

  const key = buildMockGithubAppKey();

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key.privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  await ctx.guest.curl('https://api.github.com/user');

  const rows = await waitFor(async () => {
    const found = await ctx.client.audit.list({ name: dev.name });

    expect(found).toHaveLength(1);

    return found;
  });

  const audit = JSON.stringify(rows);

  expect(audit).toInclude('"secret":"app"');
  expect(audit).not.toInclude('ghs_fake');
  expect(audit).not.toInclude('PRIVATE KEY');
  expect(audit).not.toInclude('Bearer');
});

test('it answers 502 with GitHub’s status and message when no token can be minted, and audits the refusal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.mintAnswers.push(() =>
    Response.json({ message: 'Resource not accessible' }, { status: 422 }),
  );

  ctx.answers.set('/v1', () => new Response('from the api'));

  const result = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  const refused = await waitFor(async () => {
    const found = await ctx.client.audit.refused({});

    expect(found).toHaveLength(1);

    return found;
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout:
      'impd could not get a GitHub token for api.github.com: HTTP 422: Resource not accessible\n502',
    stderr: '',
  });

  expect(refused).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      method: 'GET',
      host: 'api.github.com',
      path: '/v1',
      status: 502,
      durationMs: expect.toBeNumber(),
      reason: 'mint-failed',
      detail: 'HTTP 422: Resource not accessible',
    },
  ]);

  expect(ctx.seen.filter((entry) => entry.path === '/v1')).toStrictEqual([]);
});

test('it calls GitHub once in 30 seconds for requests that find no token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.mintAnswers.push(() => Response.json({ message: 'down' }, { status: 503 }));
  ctx.answers.set('/v1', () => new Response('from the api'));

  const minted = ctx.mints.length;

  const first = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);
  const second = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  ctx.clock.nowMs += 31_000;

  const third = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  expect([first.stdout.slice(-3), second.stdout.slice(-3), third.stdout]).toStrictEqual([
    '502',
    '502',
    'from the api200',
  ]);

  expect(ctx.mints.length - minted).toBe(2);
});

test('it answers the guest 502, naming the owner, for a grant of an owner the App is not installed on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/users/other-org/installation', () =>
    Response.json({ message: 'Not Found' }, { status: 404 }),
  );

  ctx.answers.set('/orgs/other-org/installation', () =>
    Response.json({ message: 'Not Found' }, { status: 404 }),
  );

  ctx.answers.set('/repos/other-org/widgets', () => new Response('the repo'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'other-org', repositories: ['widgets'] },
  });

  const result = await ctx.guest.curl('https://api.github.com/repos/other-org/widgets', [
    '-w',
    '%{http_code}',
  ]);

  expect(result.stdout).toInclude(
    'the GitHub App is not installed on other-org; install it there or grant a repo it covers',
  );

  expect([result.stdout.slice(-3), ctx.mints]).toStrictEqual(['502', []]);
});

test('it answers the guest 502, saying to grant again, for a github-app grant that lost its scope', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/v1', () => new Response('from the api'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  // the upgrade that gave scopes an owner leaves a grant from before it with no scope
  await seedUncheckedGrant(ctx, 'dev', 'app', { filter: undefined, scope: null });

  const result = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  expect(result.stdout).toInclude('names no GitHub owner; grant it again');
  expect([result.stdout.slice(-3), ctx.mints]).toStrictEqual(['502', []]);
});

test('it checks the grant’s filter before a mint, so a request outside it mints nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await ctx.client.grants.add({
    name: 'dev',
    secret: 'app',
    filter: { methods: ['GET'], paths: ['/repos/*/*/issues'] },
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const minted = ctx.mints.length;

  const refused = await ctx.guest.curl('https://api.github.com/repos/a/b/collaborators');

  expect(refused.stdout).toBe(
    'the grant for api.github.com does not cover GET /repos/a/b/collaborators\n',
  );

  expect(ctx.mints.length - minted).toBe(0);
});

test('it sends a request again with a new token after a 401 when it has no body, and only once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  let calls = 0;

  ctx.answers.set('/v1', () => {
    calls += 1;

    return calls === 1 ? new Response('refused', { status: 401 }) : new Response('from the api');
  });

  const result = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  expect(result).toStrictEqual({ code: 0, stdout: 'from the api200', stderr: '' });

  expect(ctx.seen.filter((entry) => entry.path === '/v1')).toStrictEqual([
    { method: 'GET', path: '/v1', authorization: 'Bearer ghs_1', bodyBytes: 0 },
    { method: 'GET', path: '/v1', authorization: 'Bearer ghs_2', bodyBytes: 0 },
  ]);
});

test('it gives the guest the 401 and mints nothing when the grant is removed while the 401 is under way', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const revoke = { done: Promise.resolve() };

  ctx.answers.set('/v1', async () => {
    revoke.done = revokeGrant(ctx.impd, 'dev', 'app');

    await waitFor(async () => {
      const grants = await listGrants(ctx.impd, 'dev');

      expect(grants).toStrictEqual([]);
    });

    return new Response('refused', { status: 401 });
  });

  const result = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  await revoke.done;

  expect(result).toStrictEqual({ code: 0, stdout: 'refused401', stderr: '' });

  expect(ctx.seen.filter((entry) => entry.path === '/v1')).toStrictEqual([
    { method: 'GET', path: '/v1', authorization: 'Bearer ghs_1', bodyBytes: 0 },
  ]);

  expect(ctx.mints).toHaveLength(1);
});

test('it gives the guest the 401 for a request with a body, drops the token, and mints a new one for the next request', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  let calls = 0;

  ctx.answers.set('/v1', () => {
    calls += 1;

    return calls === 1 ? new Response('refused', { status: 401 }) : new Response('from the api');
  });

  const first = await ctx.guest.curl('https://api.github.com/v1', [
    '-X',
    'POST',
    '--data',
    'body',
    '-w',
    '%{http_code}',
  ]);

  const second = await ctx.guest.curl('https://api.github.com/v1');

  expect(first.stdout).toBe('refused401');
  expect(second.stdout).toBe('from the api');

  expect(
    ctx.seen.filter((entry) => entry.path === '/v1').map((entry) => entry.authorization),
  ).toStrictEqual(['Bearer ghs_1', 'Bearer ghs_2']);
});

test('it forces a new mint after a 401 at most once in 5 minutes, and gives the guest the next 401', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.answers.set('/v1', () => new Response('refused', { status: 401 }));

  const first = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);
  const second = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  expect([first.stdout, second.stdout]).toStrictEqual(['refused401', 'refused401']);

  expect(
    ctx.seen.filter((entry) => entry.path === '/v1').map((entry) => entry.authorization),
  ).toStrictEqual(['Bearer ghs_1', 'Bearer ghs_2', 'Bearer ghs_3']);

  expect(ctx.mints).toHaveLength(3);
});

test('it answers 502 and audits a refusal when the mint after a 401 fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.answers.set('/v1', () => {
    ctx.mintAnswers.push(() => Response.json({ message: 'nope' }, { status: 422 }));

    return new Response('refused', { status: 401 });
  });

  const result = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  const refused = await waitFor(async () => {
    const found = await ctx.client.audit.refused({});

    expect(found).toHaveLength(1);

    return found;
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'impd could not get a GitHub token for api.github.com: HTTP 422: nope\n502',
    stderr: '',
  });

  expect(refused).toMatchObject([{ status: 502, reason: 'mint-failed', detail: 'HTTP 422: nope' }]);
});

test('it finishes a delete of a github-app secret while a mint is pending, refuses the request, and keeps no token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.answers.set('/v1', () => new Response('from the api'));

  const held = buildStubHeldAnswer();

  ctx.mintAnswers.push(held.answer);

  const requesting = ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  await held.arrived;

  const deleting = ctx.impd.secrets.removeSecret('app');

  await waitFor(async () => {
    const row = await readStoredSecret(ctx.db, 'app');

    expect(row).toBeUndefined();
  });

  held.release(
    Response.json(
      { token: 'ghs_held', expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString() },
      { status: 201 },
    ),
  );

  await expect(deleting).toResolve();

  const result = await requesting;

  expect(result).toStrictEqual({
    code: 0,
    stdout:
      'impd could not get a GitHub token for api.github.com: the secret or its grant changed during the mint\n502',
    stderr: '',
  });

  expect(ctx.seen.filter((entry) => entry.path === '/v1')).toStrictEqual([]);
});

test('it finishes a rebind of a github-app secret while a mint is pending, refuses the request, and keeps no token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const key = buildMockGithubAppKey().privateKeyPem;

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.answers.set('/v1', () => new Response('from the api'));

  const held = buildStubHeldAnswer();

  ctx.mintAnswers.push(held.answer, () =>
    Response.json(
      {
        token: 'ghs_rebind_test',
        expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString(),
        permissions: { contents: 'read' },
      },
      { status: 201 },
    ),
  );

  const requesting = ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  await held.arrived;

  const rebinding = ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key,
    githubApp: {
      clientID: 'Iv1.fakeclient',
      permissions: { contents: 'read' },
    },
    replace: true,
    rebind: true,
  });

  await waitFor(async () => {
    const grants = await listGrants(ctx.impd, 'dev');

    expect(grants).toStrictEqual([]);
  });

  held.release(
    Response.json(
      { token: 'ghs_held', expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString() },
      { status: 201 },
    ),
  );

  const rebound = await rebinding;
  const result = await requesting;

  expect(rebound).toMatchObject({ droppedGrants: 1 });

  expect(result).toStrictEqual({
    code: 0,
    stdout:
      'impd could not get a GitHub token for api.github.com: the secret or its grant changed during the mint\n502',
    stderr: '',
  });

  expect(ctx.seen.filter((entry) => entry.path === '/v1')).toStrictEqual([]);
});

test('it names GitHub’s 5xx status in the 502 of a request whose token could not be minted', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  await seedGrant(ctx.impd, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  ctx.mintAnswers.push(() => Response.json({ message: 'unavailable' }, { status: 503 }));

  const result = await ctx.guest.curl('https://api.github.com/v1', ['-w', '%{http_code}']);

  expect(result.stdout).toBe(
    'impd could not get a GitHub token for api.github.com: HTTP 503: unavailable\n502',
  );
});

test('it sends a read and refuses a push with the token minted for a read-only role', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'api.github.com': ctx.upstreamOrigin, 'github.com': ctx.upstreamOrigin },
    }),
  );

  // GitHub's endpoint on the stand-in: the token carries the permissions asked for
  ctx.answers.set('/app/installations/4242/access_tokens', () => {
    ctx.mints.push(ctx.mints.length + 1);

    return Response.json(
      {
        token: `ghs_readonly_${String(ctx.mints.length)}`,
        expires_at: new Date(ctx.clock.nowMs + 3_600_000).toISOString(),
        permissions: { contents: 'read', metadata: 'read' },
      },
      { status: 201 },
    );
  });

  ctx.answers.set('/octo/repo.git/info/refs', () => new Response('from git'));

  // GitHub refuses a push from a token minted without write access to contents
  ctx.answers.set('/octo/repo.git/git-receive-pack', () => new Response('denied', { status: 403 }));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'reader',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: {
      clientID: 'Iv1.fakeclient',
      permissions: { contents: 'read' },
    },
  });

  await seedGrant(ctx.impd, 'dev', 'reader', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: 'all' },
  });

  const read = await ctx.guest.curl(
    'https://github.com/octo/repo.git/info/refs?service=git-upload-pack',
  );

  const push = await ctx.guest.curl('https://github.com/octo/repo.git/git-receive-pack', [
    '-X',
    'POST',
    '--data',
    'push',
    '-w',
    '%{http_code}',
  ]);

  expect([read.stdout, push.stdout]).toStrictEqual(['from git', 'denied403']);
  expect(ctx.mintBodies).toStrictEqual(['{"permissions":{"contents":"read"}}']);

  // `Basic x-access-token:ghs_readonly_1`: the same read-only token on both requests
  expect(
    ctx.seen.filter((entry) => entry.path.startsWith('/octo/')).map((entry) => entry.authorization),
  ).toStrictEqual([
    'Basic eC1hY2Nlc3MtdG9rZW46Z2hzX3JlYWRvbmx5XzE=',
    'Basic eC1hY2Nlc3MtdG9rZW46Z2hzX3JlYWRvbmx5XzE=',
  ]);
});

test('it keeps sending the valid access token of a secret that needs a new sign-in', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.example.com': ctx.upstreamOrigin } }),
  );

  ctx.answers.set('/v2', () => new Response('from the api'));

  const endpoint = createStubBrokerTokenEndpoint('https://auth.example.com/oauth/token');

  network.use(endpoint.handler);

  endpoint.issue('fake-refresh-0', {
    access_token: 'fake-access-1',
    refresh_token: 'fake-refresh-1',
    expires_in: 3600,
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  await seedGrant(ctx.impd, 'dev', 'codex');

  const refreshed = await ctx.impd.secrets.refreshSecret('codex');

  await ctx.guest.curl('https://api.example.com/v2');

  expect(refreshed).toMatchObject({ oauth: { status: 'needs_login' } });

  expect(ctx.seen).toStrictEqual([
    { method: 'GET', path: '/v2', authorization: 'Bearer fake-access-1', bodyBytes: 0 },
  ]);
});

test('it opens a websocket to a granted host with the real credential in place of the placeholder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
    headers: { authorization: 'Bearer imp-broker-placeholder' },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  expect(upstream.upgrades).toStrictEqual([
    { path: '/v1/stream', authorization: 'Bearer rt-real', protocols: null },
  ]);
});

test('it passes messages both ways unchanged until the guest closes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  socket.binaryType = 'arraybuffer';

  ctx.stack.defer(() => {
    socket.close();
  });

  const echoed: (string | number[])[] = [];

  socket.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
    const data = typeof event.data === 'string' ? event.data : [...new Uint8Array(event.data)];

    echoed.push(data);
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  socket.send('{"type":"session.update"}');
  socket.send(new Uint8Array([0, 1, 254, 255]));

  await waitFor(() => {
    expect(echoed).toHaveLength(2);
  });

  socket.close(1000, 'done');

  await waitFor(() => {
    expect(upstream.closes).toHaveLength(1);
  });

  expect(upstream.received).toStrictEqual([
    '{"type":"session.update"}',
    Buffer.from([0, 1, 254, 255]),
  ]);

  expect(echoed).toStrictEqual(['{"type":"session.update"}', [0, 1, 254, 255]]);
  expect(upstream.closes).toStrictEqual([{ code: 1000, reason: 'done' }]);
});

test('it closes the guest’s websocket with the code the upstream closed with', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const closes: { code: number; reason: string }[] = [];

  socket.addEventListener('close', (event) => {
    closes.push({ code: event.code, reason: event.reason });
  });

  await waitFor(() => {
    expect(upstream.sockets).toHaveLength(1);
  });

  upstream.sockets[0]?.close(4000, 'session over');

  await waitFor(() => {
    expect(closes).toHaveLength(1);
  });

  expect(closes).toStrictEqual([{ code: 4000, reason: 'session over' }]);
});

test('it gives the guest the subprotocol the upstream picked and none of its cookies', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
    upgradeHeaders: { 'set-cookie': 'edge=abc; Secure', 'x-upstream-trace': 'trace-1' },
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  // curl prints the 101 head, then waits on the open socket until --max-time
  const result = await ctx.guest.curl('https://realtime.example.com/v1/stream', [
    '-i',
    '--max-time',
    '1',
    '-H',
    'Connection: Upgrade',
    '-H',
    'Upgrade: websocket',
    '-H',
    'Sec-WebSocket-Version: 13',
    '-H',
    `Sec-WebSocket-Key: ${Buffer.from('imp-test-socket!').toString('base64')}`,
    '-H',
    'Sec-WebSocket-Protocol: realtime, chat.v2',
  ]);

  // the first head is the proxy's answer to the CONNECT
  const head = result.stdout.split('\r\n\r\n')[1]?.toLowerCase().split('\r\n') ?? [];

  expect(head).toIncludeAllMembers([
    'http/1.1 101 switching protocols',
    'sec-websocket-protocol: realtime',
  ]);

  expect(head).not.toContainEqual(expect.toStartWith('set-cookie'));
  expect(head).not.toContainEqual(expect.toStartWith('x-upstream-trace'));

  expect(upstream.upgrades).toStrictEqual([
    { path: '/v1/stream', authorization: 'Bearer rt-real', protocols: 'realtime, chat.v2' },
  ]);
});

test('it records an audit row when a websocket opens and another with its bytes when it closes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream?token=abc', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const opened = await waitFor(async () => {
    const listed = await ctx.client.audit.list({ name: dev.name });

    expect(listed).toHaveLength(1);

    return listed;
  });

  // the proxy records the upgrade before the client sees its 101
  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  socket.send('12345');

  await waitFor(() => {
    expect(upstream.received).toHaveLength(1);
  });

  socket.close();

  const all = await waitFor(async () => {
    const listed = await ctx.client.audit.list({ name: dev.name });

    expect(listed).toHaveLength(2);

    return listed;
  });

  expect(opened).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      secret: 'rt',
      method: 'GET',
      host: 'realtime.example.com',
      path: '/v1/stream',
      status: 101,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
    },
  ]);

  expect(all[0]).toStrictEqual({
    at: expect.toBeValidDate(),
    imp: 'dev',
    secret: 'rt',
    method: 'GET',
    host: 'realtime.example.com',
    path: '/v1/stream',
    status: 101,
    requestBytes: 5,
    responseBytes: 5,
    durationMs: expect.toBeNumber(),
  });
});

test('it answers 502 and records the failure when the upstream refuses the websocket', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'realtime.example.com': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/v1/stream', () => new Response('no key', { status: 401 }));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const result = await ctx.guest.curl('https://realtime.example.com/v1/stream', [
    '-H',
    'Connection: Upgrade',
    '-H',
    'Upgrade: websocket',
    '-H',
    'Sec-WebSocket-Version: 13',
    '-H',
    `Sec-WebSocket-Key: ${Buffer.from('imp-test-socket!').toString('base64')}`,
    '-w',
    '%{http_code}',
  ]);

  const entries = await waitFor(async () => {
    const listed = await ctx.client.audit.list({ name: dev.name });

    expect(listed).toHaveLength(1);

    return listed;
  });

  expect(result).toStrictEqual({
    code: 0,
    stdout: 'could not open a websocket to realtime.example.com\n502',
    stderr: '',
  });

  expect(entries).toStrictEqual([
    {
      at: expect.toBeValidDate(),
      imp: 'dev',
      secret: 'rt',
      method: 'GET',
      host: 'realtime.example.com',
      path: '/v1/stream',
      status: 502,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
    },
  ]);
});

test('it ends the websocket when its grant is revoked while the service answers the upgrade', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const hold = Promise.withResolvers<void>();

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
    answerAfter: hold.promise,
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  await waitFor(() => {
    expect(upstream.upgrades).toHaveLength(1);
  });

  // the revoke's pass waits for the upgrade under way, as for any request
  const revoking = revokeGrant(ctx.impd, 'dev', 'rt');

  await waitFor(async () => {
    const grants = await listGrants(ctx.impd, 'dev');

    expect(grants).toStrictEqual([]);
  });

  hold.resolve();

  await revoking;

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect(upstream.closes).toHaveLength(1);
  });
});

test('it renews the leaf of a pair with an open websocket and leaves the websocket open', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await ctx.impd.secrets.addSecret({
    name: 'other',
    kind: 'custom',
    value: 'other-real',
    rules: [buildMockBrokerRule({ host: 'other.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');
  await seedGrant(ctx.impd, 'dev', 'other');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const echoed: unknown[] = [];

  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    echoed.push(event.data);
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  ctx.clock.nowMs += 340 * 86_400_000;

  // the revoke runs the pass that renews the open pair's leaf
  await revokeGrant(ctx.impd, 'dev', 'other');

  socket.send('still here');

  await waitFor(() => {
    expect(echoed).toStrictEqual(['still here']);
  });
});

test('it closes the open websockets of a revoked grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await seedGrant(ctx.impd, 'dev', 'rt');

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const closes: { code: number; reason: string }[] = [];

  socket.addEventListener('close', (event) => {
    closes.push({ code: event.code, reason: event.reason });
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  await revokeGrant(ctx.impd, 'dev', 'rt');

  await waitFor(() => {
    expect(closes).toHaveLength(1);
    expect(upstream.closes).toHaveLength(1);
  });

  expect(closes).toStrictEqual([{ code: 1008, reason: 'the grant is gone' }]);
});

test('it closes a websocket when its grant goes, before the revoke answers', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const upstream = await startStubBrokerSocketUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'socket-upstream'),
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: upstream.caPem, upstreams: { 'realtime.example.com': upstream.origin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'rt',
    kind: 'custom',
    value: 'rt-real',
    rules: [buildMockBrokerRule({ host: 'realtime.example.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'rt' });

  const bridge = await startStubBrokerGuestBridge(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
  });

  const caPem = await readFile(ctx.caFile, 'utf8');

  const socket = new WebSocket('wss://realtime.example.com/v1/stream', {
    proxy: bridge.proxyURL,
    tls: { ca: [caPem] },
  });

  ctx.stack.defer(() => {
    socket.close();
  });

  const codes: number[] = [];

  socket.addEventListener('close', (event) => {
    codes.push(event.code);
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  socket.send('before the revoke');

  await waitFor(() => {
    expect(upstream.received).toHaveLength(1);
  });

  await ctx.client.grants.remove({ name: 'dev', secret: 'rt' });

  // the guest reads the close a moment later than impd sends it, so its socket still takes this
  socket.send('after the answer');

  await waitFor(() => {
    expect(codes).toHaveLength(1);
    expect(upstream.closes).toHaveLength(1);
  });

  expect({ codes, received: upstream.received }).toStrictEqual({
    codes: [1008],
    received: ['before the revoke'],
  });
});

test("it ends a sleeping guest's connections, and none of the guest that wakes", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerHoldTarget(ctx.stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  const before = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `host.test:${String(target.port)}`,
  });

  before.sendHead();

  await before.established;

  await ctx.client.imps.sleep({ name: 'dev' });

  // before the wake, which closes what an earlier guest left open too
  await before.closed;

  await ctx.client.imps.wake({ name: 'dev' });

  const after = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `host.test:${String(target.port)}`,
  });

  after.sendHead();

  await after.established;

  // a change to the imp, which the broker hears of while the VM stays the same
  await ctx.client.imps.update({ name: 'dev', labels: { site: 'web' } });

  // answered after a close that the change caused would have reached the guest
  const last = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `host.test:${String(target.port)}`,
  });

  last.sendHead();

  await last.established;

  expect({ before: before.isOpen(), after: after.isOpen() }).toStrictEqual({
    before: false,
    after: true,
  });
});

test('it sends nothing for a guest whose imp goes to sleep while its credential is read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: ctx.upstreamCaPem, upstreams: { 'api.github.com': ctx.upstreamOrigin } }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.impd, 'dev', 'gh');

  ctx.frontGate.arm();

  const held = ctx.guest.curl('https://api.github.com/before');

  await ctx.frontGate.reached;

  ctx.terminatorGate.arm();
  ctx.frontGate.release();

  await ctx.terminatorGate.reached;

  await ctx.client.imps.sleep({ name: 'dev' });

  const cut = await held;

  ctx.terminatorGate.release();

  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.guest.curl('https://api.github.com/after');

  expect({ stdout: cut.stdout, paths: ctx.seen.map((request) => request.path) }).toStrictEqual({
    stdout: '',
    paths: ['/after'],
  });
});

test('it keeps a slot taken while a connection of its old guest is open', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const target = await startStubBrokerHoldTarget(ctx.stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  // the end of the VM has passed, so only the end of the lease can close this one
  const late = await startStubBrokerTunnel(ctx.stack, {
    proxyPort: ctx.proxyPort,
    address: '127.0.0.2',
    target: `host.test:${String(target.port)}`,
  });

  late.sendHead();

  await late.established;

  const flush = Promise.withResolvers<void>();

  onTestFinished(() => {
    flush.resolve();
  });

  ctx.flows.flushed = flush.promise;

  await ctx.client.imps.remove({ name: 'dev' });

  const leases = await listSlotLeases(ctx.db);

  const held = { slots: leases.map((lease) => lease.slot), isOpen: late.isOpen() };

  flush.resolve();

  await waitForFreeSlots(ctx.db);
  await late.closed;

  expect(held).toStrictEqual({ slots: [0], isOpen: true });
});

test('it refreshes through a token host that the test-upstreams file routes', async () => {
  const ctx = await setupTest();

  const refreshTokens: string[] = [];

  const tokenHost = await startStubBrokerTlsUpstream(ctx.stack, {
    directory: join(ctx.dataDir, 'token-host'),
    respond: async (request: Request) => {
      const text = await request.text();

      const form = new URLSearchParams(text);

      refreshTokens.push(form.get('refresh_token') ?? '');

      return Response.json({
        access_token: 'fake-access-1',
        refresh_token: 'fake-refresh-1',
        expires_in: 3600,
      });
    },
  });

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({ ca: tokenHost.caPem, upstreams: { 'auth.example.com': tokenHost.origin } }),
  );

  await ctx.impd.secrets.addSecret({
    name: 'codex',
    kind: 'oauth',
    value: 'fake-refresh-0',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    oauth: buildMockOAuthConfig({ tokenUrl: 'https://auth.example.com/oauth/token' }),
  });

  const refreshed = await ctx.impd.secrets.refreshSecret('codex');

  expect(refreshed).toMatchObject({ oauth: { status: 'ready' } });
  expect(refreshTokens).toStrictEqual(['fake-refresh-0', 'fake-refresh-1']);
});

test('it sends a secret with identity one Imp-Identity header that the verifier accepts for the imp, and none of the guest’s', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/v1/tasks', () => new Response('tasks'));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  const result = await ctx.guest.curl('https://tasks.imp.internal/v1/tasks', [
    '-H',
    'Imp-Identity: forged-1',
    '-H',
    'IMP-IDENTITY: forged-2',
    '-H',
    'imp_identity: forged-3',
    '-H',
    'Imp_Identity: forged-4',
    '-H',
    'Connection: keep-alive, imp-identity',
  ]);

  const [seen] = ctx.identities;

  const caller = await ctx.verifyToken(seen?.lines[0] ?? null);

  expect(result).toStrictEqual({ code: 0, stdout: 'tasks', stderr: '' });
  expect(seen?.lines).toHaveLength(1);
  expect(caller).toStrictEqual({ issuer: 'imp-host-a', id: dev.id, name: 'dev' });
});

test('it names the imp as it is now in the token and the audit row of a host the imp used before', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/earlier', () => new Response('tasks'));
  ctx.answers.set('/later', () => new Response('tasks'));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });
  await ctx.guest.curl('https://tasks.imp.internal/earlier');

  await seedImpName(ctx, { from: 'dev', to: 'sprout' });

  await ctx.guest.curl('https://tasks.imp.internal/later');

  const callers = await Promise.all(
    ctx.identities.map(async (seen) => ({
      path: seen.path,
      caller: await ctx.verifyToken(seen.lines[0] ?? null),
    })),
  );

  expect(callers).toStrictEqual([
    { path: '/earlier', caller: { issuer: 'imp-host-a', id: dev.id, name: 'dev' } },
    { path: '/later', caller: { issuer: 'imp-host-a', id: dev.id, name: 'sprout' } },
  ]);

  await waitFor(async () => {
    const rows = await ctx.client.audit.list({});

    expect(rows.map((row) => [row.path, row.imp])).toIncludeSameMembers([
      ['/earlier', 'dev'],
      ['/later', 'sprout'],
    ]);
  });
});

test('it names the new project of the imp in the next token and audit row', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/earlier', () => new Response('tasks'));
  ctx.answers.set('/later', () => new Response('tasks'));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });
  await ctx.guest.curl('https://tasks.imp.internal/earlier');
  await ctx.client.imps.update({ name: 'dev', project: 'garden' });
  await ctx.guest.curl('https://tasks.imp.internal/later');

  const callers = await Promise.all(
    ctx.identities.map(async (seen) => ({
      path: seen.path,
      caller: await ctx.verifyToken(seen.lines[0] ?? null),
    })),
  );

  expect(callers).toStrictEqual([
    { path: '/earlier', caller: { issuer: 'imp-host-a', id: dev.id, name: 'dev' } },
    { path: '/later', caller: { issuer: 'imp-host-a', id: dev.id, name: 'garden/dev' } },
  ]);

  await waitFor(async () => {
    const rows: readonly unknown[] = await ctx.client.audit.list({});

    expect(rows).toStrictEqual([
      {
        at: expect.toBeValidDate(),
        imp: 'garden/dev',
        secret: 'tasks',
        method: 'GET',
        host: 'tasks.imp.internal',
        path: '/later',
        status: 200,
        requestBytes: 0,
        responseBytes: 5,
        durationMs: expect.any(Number),
      },
      {
        at: expect.toBeValidDate(),
        imp: 'dev',
        secret: 'tasks',
        method: 'GET',
        host: 'tasks.imp.internal',
        path: '/earlier',
        status: 200,
        requestBytes: 0,
        responseBytes: 5,
        durationMs: expect.any(Number),
      },
    ]);
  });
});

test('it sends a secret without identity none of the guest’s Imp-Identity headers and adds none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/v1/tasks', () => new Response('tasks'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  await ctx.guest.curl('https://tasks.imp.internal/v1/tasks', [
    '-H',
    'Imp-Identity: forged-1',
    '-H',
    'imp_identity: forged-2',
    '-H',
    'Connection: keep-alive, imp-identity',
  ]);

  expect(ctx.identities).toStrictEqual([{ path: '/v1/tasks', lines: [] }]);
});

test('it sends one verified Imp-Identity line for a request the guest wrote with the header twice', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/v1/tasks', () => new Response('tasks'));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  await sendStubBrokerRawRequest({
    proxyPort: ctx.proxyPort,
    caFile: ctx.caFile,
    address: '127.0.0.2',
    host: 'tasks.imp.internal',
    raw: [
      'GET /v1/tasks HTTP/1.1',
      'Host: tasks.imp.internal',
      'Imp-Identity: forged-1',
      'Imp-Identity: forged-2',
      'Connection: close',
      '',
      '',
    ].join('\r\n'),
  });

  const [seen] = ctx.identities;

  const caller = await ctx.verifyToken(seen?.lines[0] ?? null);

  expect(ctx.identities).toHaveLength(1);
  expect(seen?.lines).toHaveLength(1);
  expect(caller).toMatchObject({ id: dev.id });
});

test('it sends the service none of the lines of an obs-folded Imp-Identity header', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/v1/tasks', () => new Response('tasks'));

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  await sendStubBrokerRawRequest({
    proxyPort: ctx.proxyPort,
    caFile: ctx.caFile,
    address: '127.0.0.2',
    host: 'tasks.imp.internal',
    raw: [
      'GET /v1/tasks HTTP/1.1',
      'Host: tasks.imp.internal',
      'Imp-Identity: forged-3a',
      ' forged-3b',
      'Connection: close',
      '',
      '',
    ].join('\r\n'),
  });

  expect(ctx.identities.flatMap((entry) => entry.lines).join(',')).not.toContain('forged');
});

test('it records each request of two imps under its sender, whatever id the sender forges', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const received: { path: string; lines: string[] }[] = [];

  const upstream = startStubBrokerPlainUpstream(ctx.stack, (request) => {
    received.push({
      path: new URL(request.url).pathname,
      lines: collectIdentityLines(request.headers),
    });

    return new Response('tasks');
  });

  const first = await createReadyImp(ctx.client, { name: 'first' });
  const second = await createReadyImp(ctx.client, { name: 'second' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [
      buildMockBrokerRule({
        host: 'tasks.imp.internal',
        identity: true,
        upstream: upstream.origin,
      }),
    ],
  });

  await ctx.client.grants.add({ name: 'first', secret: 'tasks' });
  await ctx.client.grants.add({ name: 'second', secret: 'tasks' });

  const secondGuest = buildStubBrokerGuest({
    proxyPort: ctx.proxyPort,
    caFile: ctx.caFile,
    address: '127.0.0.6',
    gateway: '127.0.0.5',
  });

  await ctx.guest.curl('https://tasks.imp.internal/v1/tasks', ['-H', `Imp-Identity: ${second.id}`]);

  await secondGuest.curl('https://tasks.imp.internal/v1/tasks', [
    '-H',
    `Imp-Identity: ${first.id}`,
  ]);

  const callers = await Promise.all(
    received.map((entry) => ctx.verifyToken(entry.lines[0] ?? null)),
  );

  expect(callers).toStrictEqual([
    { issuer: 'imp-host-a', id: first.id, name: 'first' },
    { issuer: 'imp-host-a', id: second.id, name: 'second' },
  ]);

  expect(received.map((request) => request.path)).toStrictEqual(['/v1/tasks', '/v1/tasks']);
});

test('it sends a websocket handshake the token and not the guest’s forged copy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await writeFile(
    ctx.upstreamsFile,
    JSON.stringify({
      ca: ctx.upstreamCaPem,
      upstreams: { 'tasks.imp.internal': ctx.upstreamOrigin },
    }),
  );

  ctx.answers.set('/v1/tasks', () => new Response('tasks'));

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'tasks',
    kind: 'static',
    value: 'real-token',
    rules: [buildMockBrokerRule({ host: 'tasks.imp.internal', identity: true })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  await ctx.guest.curl('https://tasks.imp.internal/v1/tasks', [
    '-H',
    'Connection: Upgrade',
    '-H',
    'Upgrade: websocket',
    '-H',
    'Sec-WebSocket-Version: 13',
    '-H',
    'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==',
    '-H',
    'Imp-Identity: forged',
    '--max-time',
    '2',
  ]);

  const [seen] = ctx.identities;

  const caller = await ctx.verifyToken(seen?.lines[0] ?? null);

  expect(seen?.lines).toHaveLength(1);
  expect(caller).toMatchObject({ id: dev.id });
});
