import { expect, jest, onTestFinished, test } from 'bun:test';
import type { ImpContract, ImpEvent } from '@impz/api';
import { pruneEvents } from '@impz/durable';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import { ROOT_TOKEN_ID } from '../identity/auth/token-store';
import { appendImpEvent } from '../platform/db/append-imp-event';
import { listApiCalls } from '../platform/db/list-api-calls';
import { readImpByName } from '../platform/db/list-imps';
import { withImpTransaction } from '../platform/db/with-imp-transaction';
import { buildSessionValue } from '../platform/http/session-cookie';
import { buildMockCheckpointRecord } from '../test-utils/imp-ops/build-mock-checkpoint-record';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { getStubPid } from '../test-utils/imps/get-stub-pid';
import { readInBackground } from '../test-utils/platform/read-in-background';
import { readQueuedText } from '../test-utils/platform/read-queued-text';
import { seedImpName } from '../test-utils/platform/seed-imp-name';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    rootToken: 'root-token',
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

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/rpc/events/stream', {
      method: 'POST',
      headers: { authorization: 'Bearer root-token', 'content-type': 'application/json' },
      body: '{}',
    }),
  );

  invariant(response.body);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  onTestFinished(() => reader.cancel());

  await reader.read();

  jest.advanceTimersByTime(400_000);
  jest.useRealTimers();

  const queued = await readQueuedText(reader, 1000);

  const frames = queued.split('\n\n').filter((frame) => frame !== '');

  expect(frames).toHaveLength(80);
  expect(frames).toSatisfyAll((frame: string) => frame === ': ');
});

test('it sends a stream with no cursor the snapshot, then each change with its reason, and no position', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'old', image: 'ubuntu' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

  const stream = readInBackground(events);

  await ctx.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.destroy({ name: 'dev' });

  await waitFor(() => {
    expect(stream.items).toPartiallyContain({ ev: 'ImpRemoved' });
  });

  controller.abort();

  await stream.ended;

  expect(stream.items).toMatchObject([
    { ev: 'ImpAdded', reason: 'snapshot', imp: { name: 'old' } },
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
  await ctx.client.imps.create({ name: 'dev', image: 'ubuntu' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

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

test('it sends a repaired event when a check finds an imp’s VM gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dead', image: 'ubuntu' });

  const dead = await readImpByName(ctx.db, 'dead');

  invariant(typeof dead?.vmId === 'string');

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

  const stream = readInBackground(events);

  ctx.fake.alive.delete(getStubPid(ctx.fake, dead));

  await ctx.client.imps.list();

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
  await ctx.client.imps.create({ name: 'alive', image: 'ubuntu' });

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
  await ctx.client.imps.create({ name: 'dev', image: 'ubuntu' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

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

  const expiresAt = ctx.now() + 1;
  const sendDashboardRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const dashboard: ContractRouterClient<ImpContract> = createORPCClient(
    new RPCLink({
      url: 'http://impd.test/rpc',
      headers: {
        cookie: `imp_session=${buildSessionValue('root-token', { tokenId: ROOT_TOKEN_ID, expiresAt })}`,
        'sec-fetch-site': 'same-origin',
      },
      fetch: sendDashboardRequest,
    }),
  );

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await dashboard.events.stream(undefined, { signal: controller.signal });

  const stream = readInBackground(events);

  const ended = await stream.ended;

  expect(ended).toBeNull();
});

test('it ends a dashboard stream at any logout, and leaves a token’s stream open', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const expiresAt = ctx.now() + 60_000;
  const sendDashboardRequest = (request: Request) => ctx.impd.api.app.handle(request);

  const dashboard: ContractRouterClient<ImpContract> = createORPCClient(
    new RPCLink({
      url: 'http://impd.test/rpc',
      headers: {
        cookie: `imp_session=${buildSessionValue('root-token', { tokenId: ROOT_TOKEN_ID, expiresAt })}`,
        'sec-fetch-site': 'same-origin',
      },
      fetch: sendDashboardRequest,
    }),
  );

  const dashboardController = new AbortController();

  onTestFinished(() => {
    dashboardController.abort();
  });

  const dashboardEvents = await dashboard.events.stream(undefined, {
    signal: dashboardController.signal,
  });

  const dashboardStream = readInBackground(dashboardEvents);

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const tokenEvents = await ctx.client.events.stream(undefined, { signal: controller.signal });

  const tokenStream = readInBackground(tokenEvents);

  const logout = await dashboard.auth.logout();
  const dashboardEnded = await dashboardStream.ended;

  await ctx.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

  const stream = readInBackground(events);

  // the stream reads from the head it takes as it opens, so an event shows only once it reads
  await waitFor(async () => {
    await ctx.impd.imps.events.write(
      {
        ev: 'GovernorDecision',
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

test('it drops a snapshot imp that fails the schema and goes on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'bad', image: 'ubuntu' });
  await ctx.client.imps.create({ name: 'good', image: 'ubuntu' });

  await seedImpName(ctx, { from: 'bad', to: 'Bad Name' });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

  const stream = readInBackground(events);

  await waitFor(() => {
    expect(stream.items).not.toBeEmpty();
  });

  await ctx.impd.imps.events.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'later',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  await waitFor(() => {
    expect(stream.items).toHaveLength(2);
  });

  controller.abort();

  expect(stream.items).toMatchObject([
    { ev: 'ImpAdded', reason: 'snapshot', imp: { name: 'good' } },
    { ev: 'GovernorDecision', name: 'later' },
  ]);
});

test('it sends a stream that resumes across an impd restart every event it missed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev' });

  const seen = await ctx.client.events.list({});

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd();
  await ctx.client.imps.wake({ name: 'dev' });

  // the log also holds the events of the durable operations, which no stream or list carries
  const missed = await ctx.client.events.list({
    after: seen.after,
    logId: seen.logId,
    limit: 1000,
  });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const stream = await ctx.client.events.stream(
    { after: seen.after, logId: seen.logId },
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

test('it lists the snapshot at the head for a reader with no cursor', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev' });

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({});

  expect(page).toStrictEqual({
    events: [
      expect.objectContaining({ ev: 'ImpAdded', reason: 'snapshot', seq: head, logId: page.logId }),
    ],
    after: head,
    logId: expect.toBeString(),
    hasMore: false,
  });
});

test('it lists every imp in the snapshot whatever the limit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.create({ name: 'docs' });

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({ limit: 1 });

  expect(page).toStrictEqual({
    events: [
      expect.objectContaining({ ev: 'ImpAdded', imp: expect.objectContaining({ name: 'dev' }) }),
      expect.objectContaining({ ev: 'ImpAdded', imp: expect.objectContaining({ name: 'docs' }) }),
    ],
    after: head,
    logId: expect.toBeString(),
    hasMore: false,
  });
});

test('it lists the events after a cursor a page at a time', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seen = await ctx.client.events.list({});

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });

  const page = await ctx.client.events.list({ after: seen.after, logId: seen.logId, limit: 1 });

  expect(page).toStrictEqual({
    events: [expect.objectContaining({ ev: 'ImpAdded', reason: 'created', seq: seen.after + 1 })],
    after: seen.after + 1,
    logId: seen.logId,
    hasMore: true,
  });
});

test('it lists a reset, then the snapshot, for a cursor from another log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev' });

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({ after: 1, logId: 'log-from-a-restored-copy' });

  expect(page.events).toStrictEqual([
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    { v: 1, at: expect.toBeValidDate(), seq: head, logId: page.logId, ev: 'Reset' },
    expect.objectContaining({ ev: 'ImpAdded', reason: 'snapshot', seq: head }),
  ]);
});

test('it lists a reset, then the snapshot, for a cursor older than the oldest event it keeps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const seen = await ctx.client.events.list({});

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.pruneEvents(ctx.now() + 8 * 86_400_000);

  const head = await ctx.readHead();
  const page = await ctx.client.events.list({ after: seen.after, logId: seen.logId });

  expect(page).toStrictEqual({
    events: [
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      { v: 1, at: expect.toBeValidDate(), seq: head, logId: seen.logId, ev: 'Reset' },
      expect.objectContaining({ ev: 'ImpAdded', reason: 'snapshot', seq: head }),
    ],
    after: head,
    logId: seen.logId,
    hasMore: false,
  });
});

test('it lists only the imps a limited token may see in a snapshot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a' });
  await ctx.client.imps.create({ name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const page = await ctx.buildClient(made.secret).events.list({});

  expect(page.events).toStrictEqual([
    expect.objectContaining({ ev: 'ImpAdded', imp: expect.objectContaining({ name: 'dev-a' }) }),
  ]);
});

test('it lists only the events of the imps a limited token may see after a cursor', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const dev = ctx.buildClient(made.secret);

  const seen = await dev.events.list({});

  await ctx.client.imps.create({ name: 'dev-a' });
  await ctx.client.imps.create({ name: 'prod' });

  const page = await dev.events.list({ after: seen.after, logId: seen.logId });

  const names = page.events.map((event) =>
    match(event)
      .with({ ev: P.union('Reset', 'Position') }, (cursor) => cursor.ev)
      .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => changed.imp.name)
      .otherwise((named) => named.name),
  );

  expect(names).toSatisfyAll((name: string) => name === 'dev-a');
  expect(page.events).toPartiallyContain({ ev: 'ImpAdded', reason: 'created' });
});

test('it sends a limited token the position past the events it may not see', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const cursor = { after: await ctx.readHead(), logId: await ctx.readLogID() };

  const events = await ctx
    .buildClient(made.secret)
    .events.stream(cursor, { signal: controller.signal });

  const stream = readInBackground(events);

  await ctx.client.imps.create({ name: 'prod' });

  const head = await ctx.readHead();

  await waitFor(() => {
    expect(stream.items.at(-1)).toMatchObject({ ev: 'Position', seq: head });
  });

  controller.abort();

  expect(stream.items).toSatisfyAll((event: ImpEvent) => event.ev === 'Position');
});

test('it sends a limited token only the position for a removed project imp’s later events, from a cursor past its last change', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const imp = buildMockImpRecord({ name: 'dev-a', project: 'shop' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp }, Date.UTC(2026, 0, 1));

  const cursor = { after: await ctx.readHead(), logId: await ctx.readLogID() };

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
  const logId = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp }, Date.UTC(2026, 0, 1));

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  expect(page.events).toStrictEqual([]);
});

test('it keeps a removed imp’s later events for a limited token that could see it, from a cursor past its last change', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const imp = buildMockImpRecord({ name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  expect(page.events).toMatchObject([{ ev: 'GovernorDecision', name: 'dev-a' }]);
});

test('it drops a project imp’s checkpoint event for a limited token that sees only the imp of the same name with no project, which changed last', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const project = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: project }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  await ctx.impd.db.log.write(
    {
      ev: 'CheckpointAdded',
      name: 'dev-a',
      checkpoint: buildMockCheckpointRecord({ impId: 'imp-project' }),
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  const versionKey = 'v';

  expect(page.events).toStrictEqual([
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: after + 1,
      logId,
      ev: 'ImpAdded',
      reason: 'created',
      imp: expect.objectContaining({ id: 'imp-plain', name: 'dev-a' }),
    },
  ]);
});

test('it sends a limited token the snapshot of only the imps with no project that it may see', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a', image: 'ubuntu' });
  await ctx.client.imps.create({ name: 'prod-a', image: 'ubuntu' });

  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx
    .buildClient(made.secret)
    .events.stream(undefined, { signal: controller.signal });

  const stream = readInBackground(events);

  await waitFor(() => {
    expect(stream.items).toHaveLength(1);
  });

  controller.abort();

  expect(stream.items).toMatchObject([
    { ev: 'ImpAdded', reason: 'snapshot', imp: { name: 'dev-a' } },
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
  const logId = await ctx.readLogID();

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
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  const versionKey = 'v';

  expect(page).toStrictEqual({
    events: [
      {
        [versionKey]: 1,
        at: new Date('2026-01-01T00:00:00.000Z'),
        seq: after + 1,
        logId,
        ev: 'CheckpointAdded',
        name: 'dev-a',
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
    logId,
    hasMore: false,
  });
});

test('it keeps a visible imp’s named event for a limited token when a removed hidden imp of the same name is in the log before its cursor', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });

  const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  const versionKey = 'v';

  expect(page.events).toStrictEqual([
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: after + 1,
      logId,
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  ]);
});

test('it forgets a removed hidden imp once a limited token’s page passes its removal, so a later imp of the same name shows its named events', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp: hidden }, Date.UTC(2026, 0, 1));
  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  const versionKey = 'v';

  expect(page.events).toStrictEqual([
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: after + 3,
      logId,
      ev: 'ImpAdded',
      reason: 'created',
      imp: expect.objectContaining({ id: 'imp-plain', name: 'dev-a' }),
    },
    {
      [versionKey]: 1,
      at: new Date('2026-01-01T00:00:00.000Z'),
      seq: after + 4,
      logId,
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  ]);
});

test('it forgets a hidden imp whose removal a prune skipped when a stream resets, so a later imp of the same name shows its named events', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const events = await ctx
    .buildClient(made.secret)
    .events.stream({ after, logId }, { signal: controller.signal });

  const read = readInBackground(events);
  const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });
  const plain = buildMockImpRecord({ id: 'imp-plain', name: 'dev-a' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2026, 0, 1));

  await waitFor(() => {
    expect(read.items).toPartiallyContain({ ev: 'Position' });
  });

  // the removal is logged and pruned inside one transaction, so the stream never reads it
  await withImpTransaction(ctx.impd.db, async (trx) => {
    await appendImpEvent(trx, { ev: 'ImpRemoved', imp: hidden }, Date.UTC(2025, 11, 1));
    await pruneEvents(trx, ctx.now() + 8 * 86_400_000);
  });

  await waitFor(() => {
    expect(read.items).toPartiallyContain({ ev: 'Reset' });
  });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: plain }, Date.UTC(2026, 0, 1));

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 0, 1),
  );

  await waitFor(() => {
    expect(read.items).toPartiallyContain({ ev: 'GovernorDecision', name: 'dev-a' });
  });
});

test('it drops a named event logged after a hidden imp’s removal and before a visible imp of the same name was created, for a limited token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  const hidden = buildMockImpRecord({ id: 'imp-project', name: 'dev-a', project: 'shop' });

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: hidden }, Date.UTC(2025, 11, 31));
  await ctx.impd.db.log.write({ ev: 'ImpRemoved', imp: hidden }, Date.UTC(2025, 11, 31));

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2025, 11, 31),
  );

  await ctx.client.imps.create({ name: 'dev-a', image: 'ubuntu' });

  const page = await ctx.buildClient(made.secret).events.list({ after, logId, limit: 3 });

  expect(page).toStrictEqual({ events: [], after: after + 3, logId, hasMore: true });
});

test('it keeps a named event logged at the same moment a visible imp the pruned log no longer holds was created, for a limited token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a', image: 'ubuntu' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const record = await readImpByName(ctx.impd.db, 'dev-a');

  invariant(record);

  await ctx.pruneEvents(ctx.now() + 8 * 86_400_000);

  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    record.createdAt.getTime(),
  );

  const page = await ctx.buildClient(made.secret).events.list({ after, logId });

  const versionKey = 'v';

  expect(page).toStrictEqual({
    events: [
      {
        [versionKey]: 1,
        at: record.createdAt,
        seq: after + 1,
        logId,
        ev: 'GovernorDecision',
        decision: 'admitted',
        name: 'dev-a',
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
    ],
    after: after + 1,
    logId,
    hasMore: false,
  });
});

test('it drops a named event logged before the log entry of a visible imp created in the same millisecond, for a limited token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a', image: 'ubuntu' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const record = await readImpByName(ctx.impd.db, 'dev-a');

  invariant(record);

  await ctx.pruneEvents(ctx.now() + 8 * 86_400_000);

  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  const createdAtMs = record.createdAt.getTime();

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    createdAtMs,
  );

  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: record }, createdAtMs);

  const page = await ctx.buildClient(made.secret).events.list({ after, logId, limit: 1 });

  expect(page).toStrictEqual({ events: [], after: after + 1, logId, hasMore: true });
});

test("it keeps a named event logged after a visible imp was created without reading the log for the imp's ImpAdded, for a limited token", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a', image: 'ubuntu' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const record = await readImpByName(ctx.impd.db, 'dev-a');

  invariant(record);

  await ctx.pruneEvents(ctx.now() + 8 * 86_400_000);

  const after = await ctx.readHead();
  const logId = await ctx.readLogID();

  const eventMs = record.createdAt.getTime() + 1000;

  await ctx.impd.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'admitted',
      name: 'dev-a',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    eventMs,
  );

  // an ImpAdded of this imp after the event: only a forward scan would find it, and the clock already
  // shows the imp older than the event
  await ctx.impd.db.log.write({ ev: 'ImpAdded', imp: record }, eventMs);

  const page = await ctx.buildClient(made.secret).events.list({ after, logId, limit: 1 });

  const versionKey = 'v';

  expect(page).toStrictEqual({
    events: [
      {
        [versionKey]: 1,
        at: new Date(eventMs),
        seq: after + 1,
        logId,
        ev: 'GovernorDecision',
        decision: 'admitted',
        name: 'dev-a',
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
    ],
    after: after + 1,
    logId,
    hasMore: true,
  });
});
