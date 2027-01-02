import { expect, jest, onTestFinished, spyOn, test } from 'bun:test';
import { publicParts } from '@impz/api';
import type { Imp, ImpContract, ImpEvent } from '@impz/api';
import { createImpClient, watchEvents } from '@impz/client';
import { appendEvent, pruneEvents } from '@impz/durable';
import { network } from '@impz/shared/test-utils/network';
import { readInBackground } from '@impz/shared/test-utils/read-in-background';
import { readQueuedText } from '@impz/shared/test-utils/read-queued-text';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { HttpResponse, http } from 'msw';
import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import { makeImpFieldReader } from '../../api/make-imp-field-reader';
import { readImpEventsAfter } from '../../core/events/read-imp-events-after';
import { readImpByName } from '../../core/rows/list-imps';
import { withImpTransaction } from '../../core/rows/with-imp-transaction';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { buildMockImpRecord } from '../../test-utils/core/build-mock-imp-record';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { buildMockCheckpointRecord } from '../../test-utils/features/build-mock-checkpoint-record';
import { seedImpName } from '../../test-utils/platform/seed-imp-name';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { listApiCalls } from '../../test-utils/services/list-api-calls';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';

async function setupTest(options: Pick<TestImpdOptions, 'env'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    rootToken: 'root-token',
    ...options,
  });

  return Object.assign(harness, {
    readHead: () => harness.impd.db.log.readHead(),
    readLogID: () => harness.impd.db.log.readLogID(),
    pruneEvents: (now: number) =>
      withImpTransaction(harness.impd.db, (trx) => pruneEvents(trx, now)),
  });
}

// oRPC's keepalive is its own setInterval, so fake timers run 400 s of a
// stream with no event: past the 360 s Bun's fetch waits for a byte
test('it sends a keepalive comment every 5 s through a stream with no event', async () => {
  const ctx = await setupTest();

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const logID = await ctx.readLogID();

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/rpc/events/stream', {
      method: 'POST',
      headers: { authorization: 'Bearer root-token', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { after: 0, logID } }),
    }),
  );

  invariant(response.body);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  onTestFinished(() => reader.cancel());

  const opening = await reader.read();

  invariant(!opening.done, 'the event stream ended before opening');

  const frames = await Array.fromAsync({ length: 80 }, async (_, slot) => {
    const reading = reader.read();

    await jest.advanceTimersByTimeAsync(4999);

    const before = Bun.peek.status(reading);

    await jest.advanceTimersByTimeAsync(1);

    invariant(
      Bun.peek.status(reading) !== 'pending',
      `the stream missed keepalive ${slot + 1} of 80`,
    );

    const frame = await reading;

    return { before, value: frame.value };
  });

  jest.useRealTimers();

  const surplus = await readQueuedText(reader, 1000);

  expect(frames).toStrictEqual(
    Array.from({ length: 80 }, () => ({ before: 'pending', value: ': \n\n' })),
  );

  expect(surplus).toBe('');
});

test('it gives one reason for each fact', async () => {
  // a domain makes impd look up its zone and its ACME directory in the background
  network.use(
    http.get('https://acme-v02.api.letsencrypt.org/directory', () => HttpResponse.error()),
    http.get('https://api.cloudflare.com/client/v4/zones', () => HttpResponse.error()),
  );

  const ctx = await setupTest({
    env: {
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  await ctx.createTestImage('ubuntu');

  const words: Record<string, readonly string[]> = {};

  const recordWords = async (step: string, run: () => Promise<unknown>) => {
    const after = await ctx.readHead();

    await run();

    const read = await readImpEventsAfter(ctx.db, { after, limit: 1000 });

    invariant(read.kind === 'events');

    words[step] = read.events.flatMap((event) =>
      match(event)
        .with({ ev: 'ImpAdded' }, () => ['created'])
        .with({ ev: 'ImpChanged' }, (changed) => [changed.reason])
        .with({ ev: 'ImpRemoved' }, () => ['removed'])
        .otherwise(() => []),
    );
  };

  await recordWords('a create', () => createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 }));
  await recordWords('a sleep', () => ctx.client.imps.sleep({ name: 'dev' }));
  await recordWords('a wake', () => ctx.client.imps.wake({ name: 'dev' }));
  await recordWords('a restart of impd', () => ctx.restartImpd());

  await recordWords('a VM that is gone', async () => {
    const imp = await readImpByName(ctx.db, 'dev');

    ctx.fake.alive.delete(getStubPid(ctx.fake, imp ?? { vmId: null }));

    await ctx.client.imps.get({ name: 'dev' });
  });

  await recordWords('a failed start', async () => {
    ctx.fake.queue('guestResume', 'fail');

    await toSettledResult(ctx.client.imps.start({ name: 'dev' }));
  });

  await recordWords('a cold boot', () => ctx.client.imps.start({ name: 'dev' }));
  await recordWords('a stop', () => ctx.client.imps.stop({ name: 'dev' }));
  await recordWords('a new size', () => ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 4096 }));

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev' });

  await recordWords('a restore', () =>
    ctx.client.checkpoints.restore({ name: 'dev', checkpoint: checkpoint.id }),
  );

  await recordWords('a setting', () =>
    ctx.client.imps.update({ name: 'dev', labels: { tier: 'db' } }),
  );

  await recordWords('a public address', () =>
    ctx.client.imps.expose({ name: 'dev', auth: 'none' }),
  );

  await recordWords('a removal', () => ctx.client.imps.remove({ name: 'dev' }));

  expect(words).toStrictEqual({
    'a create': ['created', 'booted'],
    'a sleep': ['slept'],
    'a wake': ['woke'],
    'a restart of impd': ['adopted'],
    'a VM that is gone': ['repaired'],
    'a failed start': ['failed'],
    'a cold boot': ['booted'],
    'a stop': ['stopped'],
    'a new size': ['resized'],
    'a restore': ['restored'],
    'a setting': ['updated'],
    'a public address': ['exposed'],
    'a removal': ['removed'],
  });
});

test('it sends each change after a snapshot with its reason, and nothing of an imp that did not change', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'old', image: 'ubuntu' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  await createReadyImp(ctx.client, { name: 'dev', image: 'ubuntu' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.remove({ name: 'dev' });

  await waitFor(() => {
    expect(stream.items).toPartiallyContain({ ev: 'ImpRemoved' });
  });

  controller.abort();

  await stream.ended;

  expect(stream.items).toMatchObject([
    { ev: 'ImpAdded', reason: 'created', imp: { name: 'dev' } },
    { ev: 'GovernorDecision', decision: 'admitted', name: 'dev' },
    {
      ev: 'ImpChanged',
      reason: 'booted',
      imp: { name: 'dev' },
      detail: { durationMs: expect.toBeNumber() },
    },
    {
      ev: 'ImpChanged',
      reason: 'slept',
      imp: { name: 'dev' },
      detail: { durationMs: expect.toBeNumber(), trigger: 'requested' },
    },
    { ev: 'GovernorDecision', decision: 'admitted', name: 'dev' },
    {
      ev: 'ImpChanged',
      reason: 'woke',
      imp: { name: 'dev' },
      detail: { durationMs: expect.toBeNumber() },
    },
    { ev: 'ImpRemoved', imp: { name: 'dev' } },
  ]);
});

test('it counts a young guest’s wait before a sleep in the slept event’s prepareMs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', image: 'ubuntu' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  // 200 ms short of the 1500 ms default minimum guest uptime: the sleep waits
  // the rest on the sleep clock before it pauses the VM, and the pause moves
  // that clock by nothing
  ctx.fake.setGuestUptime(1300);

  await ctx.client.imps.sleep({ name: 'dev' });

  const slept = await waitFor(() => {
    const found = stream.items.find(
      (event): event is Extract<ImpEvent, { ev: 'ImpChanged' }> =>
        event.ev === 'ImpChanged' && event.reason === 'slept',
    );

    invariant(found, 'no slept event yet');

    return found;
  });

  controller.abort();

  expect(slept.detail?.prepareMs).toBe(200);
  expect(slept.detail?.durationMs).toBeNumber();
});

test('it sends a repaired event when a caller reads one imp whose VM is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dead', image: 'ubuntu' });

  const dead = await readImpByName(ctx.db, 'dead');

  invariant(typeof dead?.vmId === 'string');

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  ctx.fake.alive.delete(getStubPid(ctx.fake, dead));

  await ctx.client.imps.get({ name: 'dead' });

  const repaired = await waitFor(() => {
    const found = stream.items.find(
      (event) => event.ev === 'ImpChanged' && event.reason === 'repaired',
    );

    invariant(found, 'no repaired event yet');

    return found;
  });

  controller.abort();

  expect(repaired).toMatchObject({ imp: { name: 'dead' } });
});

// the restarted impd adopts during its boot, before a stream could open, so the event shows only
// in the log
test('it logs an adopted change when a restarted impd adopts a running VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'alive', image: 'ubuntu' });

  const head = await ctx.db.log.readHead();

  await ctx.restartImpd();

  const read = await ctx.db.log.readAfter(head, 100);

  invariant(read.kind === 'events');

  expect(read.events).toPartiallyContain({
    ev: 'ImpChanged',
    reason: 'adopted',
    imp: expect.objectContaining({ name: 'alive', state: 'running' }),
  });
});

test('it puts a secret’s value in no event and no audit row', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 4, 6, 7, 8, 9));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', image: 'ubuntu' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_secretvalue0123456789' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.client.imps.sleep({ name: 'dev' });

  await waitFor(() => {
    expect(stream.items).toPartiallyContain({ ev: 'ImpChanged', reason: 'slept' });
  });

  controller.abort();

  // each audit row lands after its call's answer
  const calls = await waitFor(async () => {
    const listed = await listApiCalls(ctx.db, null, 100, null);

    expect(listed).toHaveLength(4);

    return listed;
  });

  expect(JSON.stringify(stream.items)).not.toInclude('ghp_secretvalue0123456789');
  expect(JSON.stringify(calls)).not.toInclude('ghp_secretvalue0123456789');

  // impd's clock is frozen, so every call takes 0 ms at the same time
  expect(calls).toStrictEqual([
    {
      procedure: 'imps.sleep',
      imp: 'dev',
      actor: 'token',
      actorName: 'root',
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      durationMs: 0,
      outcome: 'ok',
    },
    {
      procedure: 'grants.add',
      imp: 'dev',
      actor: 'token',
      actorName: 'root',
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      durationMs: 0,
      outcome: 'ok',
    },
    {
      procedure: 'secrets.add',
      actor: 'token',
      actorName: 'root',
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      durationMs: 0,
      outcome: 'ok',
    },
    {
      procedure: 'imps.create',
      imp: 'dev',
      actor: 'token',
      actorName: 'root',
      at: new Date(Date.UTC(2026, 4, 6, 7, 8, 9)),
      durationMs: 0,
      outcome: 'ok',
    },
  ]);
});

test('it ends a dashboard stream at the session’s expiry', async () => {
  const ctx = await setupTest();

  const nowMs = ctx.now();

  // a session lasts 30 days, so this one has 1 ms left
  ctx.setClock(nowMs + 1 - 30 * 24 * 60 * 60_000);

  const session = ctx.impd.dashboardSessions.buildSession('root');

  ctx.setClock(nowMs);

  const sendDashboardRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const dashboard: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: {
        cookie: `imp_session=${session}`,
        'sec-fetch-site': 'same-origin',
      },
      fetch: (url, init) => sendDashboardRequest(new Request(url, init)),
    }),
  );

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await dashboard.events.snapshot();
  const events = await dashboard.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  const ended = await stream.ended;

  expect(ended).toBeNull();
});

test('it ends an event stream when its token is removed', async () => {
  const ctx = await setupTest();

  const token = await ctx.client.tokens.create({
    name: 'watcher',
    scope: 'read',
    imps: ['dev-*'],
  });

  const caller: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: { authorization: `Bearer ${token.secret}` },
      fetch: (url, init) => ctx.impd.api.app.handle(new Request(url, init)),
    }),
  );

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await caller.events.snapshot();
  const events = await caller.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  await ctx.client.tokens.remove({ name: 'watcher' });

  const ended = await stream.ended;

  expect(ended).toBeNull();
});

test.each<{ right: string; change: { grantable?: string[]; imageRefPrefix?: string } }>([
  { right: 'a grantable secret', change: { grantable: [] } },
  { right: 'some of its images', change: { imageRefPrefix: 'ghcr.io/acme/ci/' } },
])(
  'it ends an event stream after a token loses $right and accepts the token again',
  async (row) => {
    const ctx = await setupTest();

    await ctx.client.secrets.add({ name: 'registry', kind: 'npm', value: 'synthetic-npm-value' });

    const token = await ctx.client.tokens.create({
      name: 'watcher',
      scope: 'manage',
      imps: ['dev-*'],
      grantable: ['registry'],
      imageRefPrefix: 'ghcr.io/acme/',
    });

    const caller = ctx.buildClient(token.secret);

    const controller = new AbortController();

    onTestFinished(() => {
      controller.abort();
    });

    const snapshot = await caller.events.snapshot();
    const events = await caller.events.stream(snapshot.position, { signal: controller.signal });

    const stream = readInBackground(events);

    const updated = await ctx.client.tokens.update({ name: 'watcher', ...row.change });
    const ended = await stream.ended;
    const identity = await caller.tokens.whoami();

    expect({
      ended,
      rights: { grantable: updated.grantable, imageRefPrefix: updated.imageRefPrefix },
      name: identity.name,
    }).toStrictEqual({
      ended: null,
      rights: { grantable: ['registry'], imageRefPrefix: 'ghcr.io/acme/', ...row.change },
      name: 'watcher',
    });
  },
);

test('it ends a dashboard stream at its session’s logout, and leaves a token’s stream open', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const session = ctx.impd.dashboardSessions.buildSession('root');
  const sendDashboardRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const dashboard: RouterContractClient<ImpContract> = createORPCClient(
    new RPCLink({
      origin: 'http://impd.test',
      url: '/rpc',
      headers: {
        cookie: `imp_session=${session}`,
        'sec-fetch-site': 'same-origin',
      },
      fetch: (url, init) => sendDashboardRequest(new Request(url, init)),
    }),
  );

  const dashboardController = new AbortController();

  onTestFinished(() => {
    dashboardController.abort();
  });

  const snapshot = await ctx.client.events.snapshot();

  const dashboardEvents = await dashboard.events.stream(snapshot.position, {
    signal: dashboardController.signal,
  });

  const dashboardStream = readInBackground(dashboardEvents);

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const tokenEvents = await ctx.client.events.stream(snapshot.position, {
    signal: controller.signal,
  });

  const tokenStream = readInBackground(tokenEvents);

  const logout = await dashboard.auth.logout();
  const dashboardEnded = await dashboardStream.ended;

  await createReadyImp(ctx.client, { name: 'dev', image: 'ubuntu' });

  await waitFor(() => {
    expect(tokenStream.items).toPartiallyContain({ ev: 'ImpAdded' });
  });

  controller.abort();

  expect(logout).toStrictEqual({});
  expect(dashboardEnded).toBeNull();

  expect(tokenStream.items.slice(0, 1)).toMatchObject([
    { ev: 'ImpAdded', reason: 'created', imp: { name: 'dev' } },
  ]);
});

test('it drops an event that fails the schema and goes on', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position, { signal: controller.signal });

  const stream = readInBackground(events);

  // the stream reads from the head it takes as it opens, so an event shows only once it reads
  await waitFor(async () => {
    await ctx.impd.imps.events.write(
      {
        ev: 'GovernorDecision',
        impId: null,
        decision: 'admitted',
        name: 'before',
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
      ctx.now(),
    );

    expect(stream.items).not.toBeEmpty();
  });

  // no imp is named with a space
  await ctx.impd.imps.events.write(
    {
      ev: 'GovernorDecision',
      impId: null,
      decision: 'admitted',
      name: 'boot template',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  await ctx.impd.imps.events.write(
    {
      ev: 'GovernorDecision',
      impId: null,
      decision: 'admitted',
      name: 'after',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  await waitFor(() => {
    expect(stream.items).toPartiallyContain({ name: 'after' });
  });

  controller.abort();

  expect(stream.items.map((event) => ('name' in event ? event.name : event.ev))).not.toContain(
    'boot template',
  );

  expect(ctx.logs.filter((line) => line.includes('fail the event schema'))).toStrictEqual([
    'INFO impd.events dropped 1 GovernorDecision event(s) that fail the event schema; the latest at name: must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  ]);
});

test('it fails a snapshot with an imp that fails the schema, as a list of the imps does', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'bad', image: 'ubuntu' });
  await seedImpName(ctx, { from: 'bad', to: 'Bad Name' });

  const [snapshot, listed] = await Promise.allSettled([
    ctx.client.events.snapshot(),
    ctx.client.imps.list(),
  ]);

  expect(snapshot).toMatchObject({
    status: 'rejected',
    reason: { code: 'INTERNAL_SERVER_ERROR' },
  });

  expect(listed).toMatchObject({ status: 'rejected', reason: { code: 'INTERNAL_SERVER_ERROR' } });
});

test('it fills a page with facts, each of them once, and with none of the work behind them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const before = await ctx.client.events.snapshot();

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const page = await ctx.client.events.list({ ...before.position, limit: 3 });
  const head = await ctx.readHead();

  expect({ events: page.events, rows: head - before.position.after }).toStrictEqual({
    events: [
      expect.objectContaining({ ev: 'ImpChanged', reason: 'slept' }),
      expect.objectContaining({ ev: 'GovernorDecision' }),
      expect.objectContaining({ ev: 'ImpChanged', reason: 'woke' }),
    ],
    rows: 3,
  });
});

test('it sends a stream that resumes across an impd restart every event it missed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd();
  await ctx.client.imps.wake({ name: 'dev' });

  const missed = await ctx.client.events.list({
    after: seen.after,
    logID: seen.logID,
    limit: 1000,
  });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const stream = await ctx.client.events.stream(
    { after: seen.after, logID: seen.logID },
    { signal: controller.signal },
  );

  const read = readInBackground(stream);

  const received = await waitFor(() => {
    expect(read.items).toHaveLength(missed.events.length);

    return read.items;
  });

  controller.abort();

  expect(received.map((event) => event.seq)).toStrictEqual(missed.events.map((event) => event.seq));
});

test('it sends a watch that reconnects after its stream drops every event it missed, and none it read before', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const link = { drop: new AbortController(), held: Promise.resolve() };

  const client = createImpClient({
    url: 'http://impd.test',
    token: 'root-token',
    fetch: async (request) => {
      await link.held;

      const response = await ctx.impd.api.app.handle(request);

      const drop = new AbortController();

      link.drop = drop;

      invariant(response.body);

      return new Response(
        response.body.pipeThrough(new TransformStream(), { signal: drop.signal }),
        response,
      );
    },
  });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const received: ImpEvent[] = [];
  const cursors: unknown[] = [];

  const before = await ctx.client.events.snapshot();

  const opened = before.position;

  const watching = watchEvents(client, {
    onEvent: (event) => {
      received.push(event);
    },
    onOpen: (_attempt, cursor) => {
      cursors.push(cursor);
    },
    signal: controller.signal,
    reconnect: { delayMs: 1 },
  });

  await waitFor(() => {
    expect(cursors).toHaveLength(1);
  });

  await ctx.impd.imps.events.write(
    {
      ev: 'GovernorDecision',
      impId: null,
      decision: 'admitted',
      name: 'read',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  const read = await waitFor(() => {
    expect(received).toHaveLength(1);

    return received[0];
  });

  invariant(read);

  const logged = Promise.withResolvers<void>();

  link.held = logged.promise;

  link.drop.abort();

  await ctx.impd.imps.events.write(
    {
      ev: 'GovernorDecision',
      impId: null,
      decision: 'admitted',
      name: 'missed-first',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  await ctx.impd.imps.events.write(
    {
      ev: 'GovernorDecision',
      impId: null,
      decision: 'admitted',
      name: 'missed-second',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  logged.resolve();

  await waitFor(() => {
    expect(received).toHaveLength(3);
  });

  controller.abort();

  await watching;

  expect(received).toMatchObject([
    { ev: 'GovernorDecision', name: 'read' },
    { ev: 'GovernorDecision', name: 'missed-first' },
    { ev: 'GovernorDecision', name: 'missed-second' },
  ]);

  expect(cursors).toStrictEqual([opened, { after: read.seq, logID: read.logID }]);
});

test('it resumes from a legacy catalog change without replaying the core twin', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const core = ctx.impd.tableCore;

  const publishCatalog = (trigger: string) =>
    core.transact((trx) => core.appendChange(trx, toTagged<ImpID>(imp.id), 'updated', { trigger }));

  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  await publishCatalog('catalog-opened');

  const first = await ctx.client.events.stream({ after: seen.after, logID: seen.logID });
  const firstStep = await first.next();

  await first.return?.();

  invariant(firstStep.done === false && firstStep.value.ev === 'ImpChanged');

  const opened = firstStep.value;
  const cursor = { after: opened.seq, logID: opened.logID };

  const afterOpen = await ctx.client.events.list(cursor);

  await publishCatalog('catalog-closed');

  const resumed = await ctx.client.events.stream(cursor);
  const nextStep = await resumed.next();

  await resumed.return?.();

  invariant(nextStep.done === false && nextStep.value.ev === 'ImpChanged');

  const closed = nextStep.value;

  expect({
    opened: [opened.imp.id, opened.reason, opened.detail?.trigger],
    afterOpen: afterOpen.events,
    after: afterOpen.after,
    closed: [closed.imp.id, closed.reason, closed.detail?.trigger],
    advanced: closed.seq > afterOpen.after,
  }).toStrictEqual({
    opened: [imp.id, 'updated', 'catalog-opened'],
    afterOpen: [],
    after: opened.seq,
    closed: [imp.id, 'updated', 'catalog-closed'],
    advanced: true,
  });
});

test('it replays a checkpoint capture once across a restart and a numeric reconnect', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev', label: 'before' });

  await ctx.restartImpd();

  const page = await ctx.client.events.list({ after: seen.after, logID: seen.logID });
  const next = await ctx.client.events.list({ after: page.after, logID: page.logID });

  expect([
    page.events.filter((event) => event.ev === 'CheckpointAdded'),
    next.events,
  ]).toStrictEqual([[expect.objectContaining({ ev: 'CheckpointAdded', checkpoint })], []]);
});

test('it gives every imp in a snapshot, and the end of the log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'docs' });

  const snapshot = await ctx.client.events.snapshot();

  expect(snapshot).toStrictEqual({
    imps: [
      expect.objectContaining({ name: 'dev', state: 'running' }),
      expect.objectContaining({ name: 'docs', state: 'running' }),
    ],
    position: { after: await ctx.readHead(), logID: await ctx.readLogID() },
  });
});

test('it gives an imp the same fields in a snapshot, an event and imps.get', async () => {
  // the DNS provider never answers, so the record of the public address stays late
  network.use(
    http.get('https://acme-v02.api.letsencrypt.org/directory', () => HttpResponse.error()),
    http.get('https://api.cloudflare.com/client/v4/zones', () => HttpResponse.error()),
  );

  const ctx = await setupTest({
    env: {
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev', project: 'shop' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: true, restarts: 7 },
  });

  await ctx.client.sessions.list({ name: 'shop/dev' });
  await ctx.impd.idle.runCheck();
  await ctx.client.imps.expose({ name: 'shop/dev', auth: 'none' });

  const before = await ctx.client.events.snapshot();

  await ctx.client.imps.update({ name: 'shop/dev', labels: { role: 'web' } });

  const page = await ctx.client.events.list(before.position);
  const snapshot = await ctx.client.events.snapshot();
  const shown = await ctx.client.imps.get({ name: 'shop/dev' });

  const [changed] = page.events;

  invariant(changed?.ev === 'ImpChanged');
  invariant(imp.owner);

  const view: Imp = {
    id: imp.id,
    name: 'dev',
    project: 'shop',
    labels: { role: 'web' },
    owner: imp.owner,
    image: 'ubuntu',
    state: 'running',
    vcpus: 2,
    memoryMib: 2048,
    maxMemoryMib: 2048,
    diskMib: 1,
    backup: true,
    ip: '10.66.0.2',
    slot: 0,
    port: 40_000,
    httpPort: 8080,
    url: 'http://dev--shop.imp.localhost:7080',
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    lastActiveAt: new Date(Date.UTC(2026, 0, 1)),
    ramMib: 300,
    rssMib: 340,
    sessions: 0,
    cpu: { limit: null, weight: 100 },
    inner: { up: true, restarts: 7 },
    leases: { leases: [], otherCount: 0 },
    public: { auth: 'none' },
    resources: { wakeCount: 0, awakeMs: 0 },
  };

  // imps.get adds what its caller may do and a late DNS record
  expect({ snapshot: snapshot.imps, event: changed.imp, shown }).toStrictEqual({
    snapshot: [view],
    event: view,
    shown: {
      ...view,
      canExec: true,
      allowedActions: ['use', 'sleep', 'stop', 'update', 'copy', 'remove'],
      public: { auth: 'none', warning: expect.stringContaining('is not written yet') },
    },
  });
});

test('it misses no change around a snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const readHead = ctx.impd.imps.events.readHead;

  // the imp changes once the snapshot has its position, and before it reads the imps
  const headRead = spyOn(ctx.impd.imps.events, 'readHead').mockImplementationOnce(async () => {
    const head = await readHead();

    await ctx.client.imps.update({ name: 'dev', labels: { when: 'during' } });

    return head;
  });

  onTestFinished(() => {
    headRead.mockRestore();
  });

  const snapshot = await ctx.client.events.snapshot();

  await ctx.client.imps.update({ name: 'dev', labels: { when: 'after' } });

  const page = await ctx.client.events.list(snapshot.position);

  expect({
    snapshot: snapshot.imps.map((imp) => imp.labels),
    events: page.events.map((event) => event.ev === 'ImpChanged' && event.imp.labels),
  }).toStrictEqual({
    snapshot: [{ when: 'during' }],
    events: [{ when: 'during' }, { when: 'after' }],
  });
});

test('it lists the events after a cursor a page at a time', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const page = await ctx.client.events.list({ after: seen.after, logID: seen.logID, limit: 3 });

  expect(page).toStrictEqual({
    events: [
      expect.objectContaining({ ev: 'ImpAdded', reason: 'created', seq: seen.after + 1 }),
      expect.objectContaining({ ev: 'GovernorDecision', seq: seen.after + 2 }),
      expect.objectContaining({ ev: 'ImpChanged', reason: 'booted', seq: seen.after + 3 }),
    ],
    after: seen.after + 3,
    logID: seen.logID,
    hasMore: true,
  });
});

test('it removes a hidden claim from the caller view and shows an add when the claim ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });
  const before = await ctx.client.events.snapshot();

  const cursor = before.position;
  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('private-work-key');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'keep',
        isHidden: true,
        refusal: buildRefused('MOVING', 'Held by the fixture.'),
      }),
    );

    invariant(!isRefused(result));
  });

  await expect(ctx.client.imps.get({ name: imp.name })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  const snapshot = await ctx.client.events.snapshot();

  expect(snapshot.imps).toStrictEqual([]);

  const id = toTagged<ImpID>(imp.id);

  await core.transact((trx) =>
    core.imps.writeImp(trx, { id, by: 'impd', token }, { httpPort: 8081 }),
  );

  await core.transact((trx) => core.imps.writeImp(trx, { id, by: 'impd', token }, { claim: null }));

  const events = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

  expect(events.events).toStrictEqual([
    expect.objectContaining({ ev: 'ImpRemoved', imp: expect.objectContaining({ id }) }),
    expect.objectContaining({
      ev: 'ImpAdded',
      reason: 'appeared',
      imp: expect.objectContaining({ id, httpPort: 8081 }),
    }),
  ]);

  expect(JSON.stringify(events)).not.toContain('private-work-key');
});

test('it removes an imp that leaves sight, and adds one that comes into it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web', project: 'shop' });
  await createReadyImp(ctx.client, { name: 'api', project: 'lab' });

  const made = await ctx.client.tokens.create({
    name: 'shop',
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
  });

  const shop = ctx.buildClient(made.secret);

  const before = await shop.events.snapshot();

  const cursor = before.position;

  await ctx.client.imps.update({ name: 'shop/web', project: 'lab', labels: { team: 'secret' } });
  await ctx.client.imps.update({ name: 'lab/api', project: 'shop' });

  const page = await shop.events.list({ after: cursor.after, logID: cursor.logID });

  expect(page.events).toStrictEqual([
    expect.objectContaining({
      ev: 'ImpRemoved',
      imp: expect.objectContaining({ name: 'web', project: 'shop' }),
    }),
    expect.objectContaining({
      ev: 'ImpAdded',
      reason: 'appeared',
      imp: expect.objectContaining({ name: 'api', project: 'shop' }),
    }),
  ]);

  expect(JSON.stringify(page.events)).not.toMatch(/lab|secret/u);

  // how the imp is now belongs to its new place
  expect(page.events[0]).not.toHaveProperty('imp.ramMib');
});

test('it lists an imp that left sight as it was then, however late the read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web', project: 'shop' });

  const made = await ctx.client.tokens.create({
    name: 'shop',
    grants: [{ scope: 'read', on: { projects: ['shop'] } }],
  });

  const shop = ctx.buildClient(made.secret);

  const before = await shop.events.snapshot();

  const seen = before.position;

  await ctx.client.imps.update({ name: 'shop/web', project: 'lab' });

  const early = await shop.events.list({ after: seen.after, logID: seen.logID });

  ctx.setClock(ctx.now() + 60_000);

  const late = await shop.events.list({ after: seen.after, logID: seen.logID });

  expect(late.events).toStrictEqual([
    expect.objectContaining({
      ev: 'ImpRemoved',
      imp: expect.objectContaining({ resources: { wakeCount: 0, awakeMs: 0 } }),
    }),
  ]);

  expect(late.events).toStrictEqual(early.events);
});

test('it shows an image builder in neither a snapshot nor the events after one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const before = await ctx.client.events.snapshot();

  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'ubuntu', kind: 'builder' });

  const after = await ctx.client.events.snapshot();
  const page = await ctx.client.events.list(before.position);

  expect({ imps: after.imps, events: page.events }).toStrictEqual({ imps: [], events: [] });
});

test('it leaves out an old event of an image builder that had no claim yet', async () => {
  const ctx = await setupTest();
  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  const imp = buildMockImpRecord({ name: 'imp-build-old', kind: 'builder' });

  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp }, Date.UTC(2026, 0, 1));

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({ after, logID });

  expect(page).toStrictEqual({ events: [], after: head, logID, hasMore: false });
});

test.each(['stream', 'list'])(
  'it refuses a call of events.%s with a cursor that does not name its log',
  async (call) => {
    const ctx = await setupTest();

    const response = await ctx.impd.api.app.handle(
      new Request(`http://impd.test/rpc/events/${call}`, {
        method: 'POST',
        headers: { authorization: 'Bearer root-token', 'content-type': 'application/json' },
        body: JSON.stringify({ json: { after: 0 } }),
      }),
    );

    const refusal: unknown = await response.json();

    expect({ status: response.status, refusal }).toMatchObject({
      status: 400,
      refusal: { json: { code: 'BAD_REQUEST', data: { issues: [{ path: ['logID'] }] } } },
    });
  },
);

test('it lists a reset alone for a cursor from another log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({ after: 1, logID: 'log-from-a-restored-copy' });

  expect(page.events).toStrictEqual([
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    { v: 1, at: expect.toBeValidDate(), seq: head, logID: page.logID, ev: 'Reset' },
  ]);
});

test('it lists a reset alone for a cursor older than the oldest event it keeps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.pruneEvents(ctx.now() + 8 * 86_400_000);

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({ after: seen.after, logID: seen.logID });

  expect(page).toStrictEqual({
    events: [
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      { v: 1, at: expect.toBeValidDate(), seq: head, logID: seen.logID, ev: 'Reset' },
    ],
    after: head,
    logID: seen.logID,
    hasMore: false,
  });
});

test('it gives a limited token a snapshot of only the imps that it may see', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const snapshot = await ctx.buildClient(made.secret).events.snapshot();

  expect(snapshot.imps).toStrictEqual([expect.objectContaining({ name: 'dev-a' })]);
});

test('it lists only the events of the imps a limited token may see after a cursor', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const dev = ctx.buildClient(made.secret);

  const before = await dev.events.snapshot();

  const seen = before.position;

  const imp = await createReadyImp(ctx.client, { name: 'dev-a' });

  await createReadyImp(ctx.client, { name: 'prod' });

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev-a' });

  await ctx.client.checkpoints.create({ name: 'prod' });

  const page = await dev.events.list({ after: seen.after, logID: seen.logID });

  const names = page.events.map((event) =>
    match(event)
      .with({ ev: P.union('Reset', 'Position') }, (cursor) => cursor.ev)
      .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => changed.imp.name)
      .otherwise((named) => named.name),
  );

  expect(names).toSatisfyAll((name: string) => name === 'dev-a');
  expect(page.events).toPartiallyContain({ ev: 'ImpAdded', reason: 'created' });

  const versionKey = 'v';

  const envelope = {
    [versionKey]: 1 as const,
    at: expect.toBeValidDate(),
    seq: expect.toBeNumber(),
    logID: seen.logID,
  };

  const named = page.events.filter(
    (event) => event.ev === 'GovernorDecision' || event.ev === 'CheckpointAdded',
  );

  expect(named).toStrictEqual([
    {
      ...envelope,
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      impID: imp.id,
      trigger: 'admission',
      usedMib: expect.toBeNumber(),
      budgetMib: expect.toBeNumber(),
      reserveMib: expect.toBeNumber(),
    },
    { ...envelope, ev: 'CheckpointAdded', name: 'dev-a', impID: imp.id, checkpoint },
  ]);
});

test('it sends a limited token the position past the events it may not see', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const cursor = { after: await ctx.readHead(), logID: await ctx.readLogID() };

  const events = await ctx
    .buildClient(made.secret)
    .events.stream(cursor, { signal: controller.signal });

  const stream = readInBackground(events);

  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.imps.update({ name: 'prod', labels: { stage: 'prod' } });

  // The stream advances to the last imp event. Internal rows may follow it in the same commit.
  const page = await ctx.client.events.list(cursor);

  const updated = page.events.at(-1);

  invariant(
    updated?.ev === 'ImpChanged' && updated.reason === 'updated' && updated.imp.name === 'prod',
  );

  await waitFor(() => {
    expect(stream.items.at(-1)).toStrictEqual({
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: expect.toBeValidDate(),
      seq: updated.seq,
      logID: cursor.logID,
      ev: 'Position',
    });
  });

  controller.abort();

  expect(stream.items).toSatisfyAll((event: ImpEvent) => event.ev === 'Position');
});

test('it sends a limited token only the position for a removed project imp’s later events, from a cursor past its last change', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const imp = buildMockImpRecord({ name: 'dev-a', project: 'shop' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp }, Date.UTC(2026, 0, 1));

  const cursor = { after: await ctx.readHead(), logID: await ctx.readLogID() };

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx
    .buildClient(made.secret)
    .events.stream(cursor, { signal: controller.signal });

  const stream = readInBackground(events);

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: imp.id,
      imp,
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp }, Date.UTC(2026, 0, 1));

  const head = await ctx.readHead();

  await waitFor(() => {
    expect(stream.items.at(-1)).toMatchObject({ ev: 'Position', seq: head });
  });

  controller.abort();

  expect(stream.items).toSatisfyAll((event: ImpEvent) => event.ev === 'Position');
});

test('it drops a removed project imp’s later events that a limited token could not see, from a cursor past its last change', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const imp = buildMockImpRecord({ name: 'dev-a', project: 'shop' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: imp.id,
      imp,
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp }, Date.UTC(2026, 0, 1));

  const page = await ctx.buildClient(made.secret).events.list({ after, logID });

  expect(page.events).toStrictEqual([]);
});

test('it keeps a removed imp’s later events for a limited token that could see it, from a cursor past its last change', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const imp = buildMockImpRecord({ name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: imp.id,
      imp,
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logID });

  expect(page.events).toMatchObject([{ ev: 'GovernorDecision', name: 'dev-a' }]);
});

test('it drops a project imp’s checkpoint event for a limited token that sees only the imp of the same name with no project, which changed last', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const project = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: project }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  const added = await ctx.readHead();

  await ctx.impd.db.log.write(
    {
      ev: 'CheckpointAdded',
      name: 'dev-a',
      checkpoint: buildMockCheckpointRecord({ impId: 'imp-project' }),
      imp: project,
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logID });

  const versionKey = 'v';

  expect(page.events).toStrictEqual([
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: added,
      logID,
      ev: 'ImpAdded',
      reason: 'created',
      imp: expect.objectContaining({ id: 'imp-plain', name: 'dev-a' }),
    },
  ]);
});

test('it keeps a visible imp’s checkpoint event for a limited token when a removed hidden imp of the same name is in the log', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  const checkpoint = buildMockCheckpointRecord({
    id: 'cp-before',
    impId: 'imp-plain',
    label: 'before upgrade',
    createdAt: new Date('2025-12-31T00:00:00.000Z'),
    sizeBytes: 4096,
    diskBytes: 3 * 1_048_576,
  });

  await ctx.impd.db.log.write(
    {
      ev: 'CheckpointAdded',
      name: 'dev-a',
      checkpoint,
      imp: plain,
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logID });

  const versionKey = 'v';

  expect(page).toStrictEqual({
    events: [
      {
        [versionKey]: 1,
        at: new Date('2026-01-01T00:00:00.000Z'),
        seq: after + 1,
        logID,
        ev: 'CheckpointAdded',
        name: 'dev-a',
        impID: 'imp-plain',
        checkpoint: {
          id: 'cp-before',
          createdAt: new Date('2025-12-31T00:00:00.000Z'),
          diskMib: 3,
          label: 'before upgrade',
          sizeBytes: 4096,
        },
      },
    ],
    after: after + 1,
    logID,
    hasMore: false,
  });
});

test('it keeps a visible imp’s name-only event for a limited token when a removed hidden imp of the same name is in the log before its cursor', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-plain',
      imp: plain,
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  const head = await ctx.readHead();
  const page = await ctx.buildClient(made.secret).events.list({ after, logID });

  const versionKey = 'v';

  expect(page.events).toStrictEqual([
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: head,
      logID,
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      impID: 'imp-plain',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  ]);
});

test.each([
  { order: 'after', eventMs: Date.UTC(2000, 0, 1) },
  { order: 'before', eventMs: Date.UTC(2100, 0, 1) },
])(
  'it drops a removed hidden imp’s name-only event for a limited token when a visible imp now has its name, created by the clock $order the event',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

    const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });

    await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2025, 11, 1));
    await ctx.pruneEvents(ctx.now() + 8 * 86_400_000);

    const after = await ctx.readHead();
    const logID = await ctx.readLogID();

    await ctx.impd.db.log.write(
      {
        ev: 'GovernorDecision',
        impId: 'imp-project',
        imp: hidden,
        decision: 'admitted',
        name: 'dev-a',
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
      row.eventMs,
    );

    await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp: hidden }, row.eventMs);

    await createReadyImp(ctx.client, { name: 'dev-a', image: 'ubuntu' });

    // the decision takes two positions, the core's own event and then the entry
    const page = await ctx.buildClient(made.secret).events.list({ after, logID, limit: 2 });

    expect(page).toStrictEqual({ events: [], after: after + 2, logID, hasMore: true });
  },
);

test('it sends a host manager a name-only event logged with no imp ID', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'ubuntu' });

  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  await appendEvent(ctx.impd.db, {
    at: Date.UTC(2026, 0, 1),
    kind: 'GovernorDecision',
    targetId: null,
    operationId: null,
    payload: {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  });

  const page = await ctx.client.events.list({ after, logID });

  const versionKey = 'v';

  expect(page.events).toStrictEqual([
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: after + 1,
      logID,
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  ]);
});

test('it drops a name-only event logged with no imp ID for a limited token that may see the imp of its name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'ubuntu' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const after = await ctx.readHead();
  const logID = await ctx.readLogID();

  await appendEvent(ctx.impd.db, {
    at: Date.UTC(2026, 0, 1),
    kind: 'AgentExec',
    targetId: null,
    operationId: null,
    payload: {
      ev: 'AgentExec',
      name: 'dev-a',
      actor: 'token',
      actorName: 'ops',
      tty: false,
      command: 'uptime',
    },
  });

  const page = await ctx.buildClient(made.secret).events.list({ after, logID });

  expect(page).toStrictEqual({ events: [], after: after + 1, logID, hasMore: false });
});

test('it keeps inner status on snapshots and never gives a previous VM the new guest’s answer', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const opened = await ctx.client.events.snapshot();

  const cursor = opened.position;

  const imp = await createReadyImp(ctx.client, { name: 'hazel' });

  await ctx.client.imps.sleep({ name: imp.name });
  await ctx.client.imps.wake({ name: imp.name });

  const inner = { up: true, restarts: 7 };

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, { inner });

  await ctx.client.sessions.list({ name: imp.name });

  const before = await ctx.client.events.snapshot();
  const history = await ctx.client.events.list(cursor);

  const [live] = before.imps;
  const wake = history.events.at(-1);

  invariant(live);
  invariant(wake?.ev === 'ImpChanged' && wake.imp.state === 'running');

  await ctx.impd.idle.runCheck();

  const snapshot = await ctx.client.events.snapshot();
  const page = await ctx.client.events.list(cursor);

  expect(snapshot).toStrictEqual({ ...before, imps: [{ ...live, inner }] });

  expect(page).toStrictEqual({
    ...history,
    events: [...history.events.slice(0, -1), { ...wake, imp: { ...wake.imp, inner } }],
  });
});

test('it preserves the original inner status when a caller receives a view after a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'elm' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const first = await startTestGuest(paths.vsockSocket, { inner: { up: true, restarts: 4 } });

  await ctx.impd.idle.runCheck();

  const original = await ctx.client.imps.get({ name: imp.name });

  first.close();

  await ctx.client.imps.sleep({ name: imp.name });

  const sleeping = await ctx.client.imps.get({ name: imp.name });

  await ctx.client.imps.wake({ name: imp.name });

  await startTestGuest(paths.vsockSocket, { inner: { up: false, restarts: 8 } });

  await ctx.impd.idle.runCheck();

  const current = await ctx.impd.tableCore.readViewImps([imp.id]);

  const read = makeImpFieldReader(publicParts, ctx.impd.parts, ctx.clock);

  invariant(read);

  const presented = await read([original, sleeping], current, {
    principal: buildMockPrincipal(),
    ended: new AbortController().signal,
    access: {
      decideImp: () => null,
      canSee: () => true,
      isHostReader: () => true,
      isHostManager: () => true,
    },
  });

  expect(original.inner).toStrictEqual({ up: true, restarts: 4 });
  expect(sleeping.inner).toBeUndefined();
  expect(presented).toStrictEqual([original, sleeping]);
});
