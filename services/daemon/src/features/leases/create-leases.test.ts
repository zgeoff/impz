import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { toCoreImpID } from '../../core/to-core-imp-id';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import { readImpByName } from '../../platform/db/list-imps';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildMockLeaseHolder } from './test-utils/build-mock-lease-holder';
import { seedLease } from './test-utils/seed-lease';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const leaseReads = buildQueryGate('imp_leases');

  const harness = await startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
    wrapDatabase: leaseReads.wrap,
  });

  const events: LoggedImpEvent[] = [];

  const unsubscribe = harness.imps.events.subscribe((event) => {
    events.push(event);
  });

  stack.defer(unsubscribe);

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  return Object.assign(harness, {
    events,
    leaseReads,
    sendToImpd,
    client: createImpClient({ url: 'http://impd.test', token: TEST_TOKEN, fetch: sendToImpd }),
  });
}

test('it answers an acquire with the lease’s owner and end', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  const leased = await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const principal = ctx.impd.tokens.authenticate(made.secret)?.id.sub;

  invariant(principal !== undefined);

  expect(leased).toStrictEqual({
    name: 'dev',
    owner: {
      principal,
      display: 'a',
      label: 'job',
    },
    until: new Date(ctx.now() + 60_000),
  });
});

test('it lists a token only its own leases', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await second.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 120 });

  const seen = await first.leases.list({});

  expect(seen.map((lease) => lease.owner.display)).toStrictEqual(['a']);
});

test('it lists root every owner’s lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await second.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 120 });

  const seen = await ctx.client.leases.list({ name: 'dev' });

  expect(seen.map((lease) => lease.owner.display).toSorted()).toStrictEqual(['a', 'b']);
});

test('it names a token’s own leases on the imp and counts the others', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await second.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 120 });

  const imp = await first.imps.get({ name: 'dev' });

  expect(imp.leases?.leases.map((lease) => lease.owner.display)).toStrictEqual(['a']);
  expect(imp.leases?.otherCount).toBe(1);
});

test('it names every lease on the imp to root and holds it until the longest ends', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await second.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 120 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.leases?.otherCount).toBe(0);
  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 120_000));
});

test('it releases only the caller’s own lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await second.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 120 });

  const released = await first.leases.release({ name: 'dev', label: 'job' });
  const left = await ctx.client.leases.list({});

  expect(released).toStrictEqual({ released: true });
  expect(left.map((lease) => lease.owner.display)).toStrictEqual(['b']);
});

test('it answers a release of a lease already released with released false', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await ctx.client.leases.release({ name: 'dev', label: 'job' });

  const again = await ctx.client.leases.release({ name: 'dev', label: 'job' });

  expect(again).toStrictEqual({ released: false });
});

test('it moves the end of a live lease on a renew', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });

  ctx.advance(20_000);

  const renewed = await ctx.client.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 30 });

  expect(renewed.until).toStrictEqual(new Date(ctx.now() + 30_000));
});

test('it never shortens a lease on a renew with a shorter ttl', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const leased = await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });
  const kept = await ctx.client.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 10 });

  expect(kept.until).toStrictEqual(leased.until);
});

test('it refuses a renew of an ended lease and wakes nothing', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });

  ctx.advance(30_000);

  await ctx.client.imps.sleep({ name: 'dev' });

  await expect(
    ctx.client.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 30 }),
  ).rejects.toMatchObject({ code: 'LEASE_NOT_HELD' });

  const imp = await ctx.client.imps.get({ name: 'dev' });
  const leases = await ctx.client.leases.list({});

  expect(imp.state).toBe('sleeping');
  expect(imp.holdUntil).toBeUndefined();
  expect(leases).toStrictEqual([]);
});

test('it wakes a sleeping imp on an acquire', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.state).toBe('running');
});

test('it emits held with the lease counts but no owners on an acquire', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const held = await waitFor(() => {
    const found = ctx.events.find((event) => event.ev === 'ImpChanged' && event.reason === 'held');

    invariant(found?.ev === 'ImpChanged');

    return found;
  });

  const presented = await ctx.imps.toApi(held.imp);

  expect(presented).toMatchObject({ leases: { leases: [], otherCount: 1 } });
});

test('it refuses a lease with the label hold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(
    ctx.client.leases.acquire({ name: 'dev', label: 'hold', ttlSeconds: 60 }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it refuses another token’s sleep of a leased imp with LEASED and hides the owner', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  await expect(second.imps.sleep({ name: 'dev' })).rejects.toMatchObject({
    code: 'LEASED',
    data: { leases: [], otherCount: 1 },
  });
});

test('it refuses the owner’s stop of a leased imp with LEASED naming its lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const caller = ctx.impd.tokens.authenticate(made.secret);

  invariant(caller);

  await expect(first.imps.stop({ name: 'dev' })).rejects.toMatchObject({
    code: 'LEASED',
    data: {
      leases: [
        {
          owner: { principal: caller.id.sub, label: 'job' },
        },
      ],
      otherCount: 0,
    },
  });
});

test('it refuses root’s sleep of a leased imp with LEASED and keeps it running', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  await expect(ctx.client.imps.sleep({ name: 'dev' })).rejects.toMatchObject({
    code: 'LEASED',
    data: { otherCount: 0 },
  });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.state).toBe('running');
});

test('it ends every lease on a forced sleep and keeps the holds', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await first.leases.acquire({ name: 'dev', label: 'other', ttlSeconds: 60 });
  await ctx.client.imps.hold({ name: 'dev', seconds: 600 });

  const asleep = await ctx.client.imps.sleep({ name: 'dev', force: true });
  const leases = await ctx.client.leases.list({ name: 'dev' });

  expect(asleep.state).toBe('sleeping');
  expect(asleep.holdUntil).toStrictEqual(new Date(ctx.now() + 600_000));
  expect(leases.map((lease) => lease.owner.label)).toStrictEqual(['hold']);
});

test('it emits released with the count of leases a forced sleep ended', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await first.leases.acquire({ name: 'dev', label: 'other', ttlSeconds: 60 });
  await ctx.client.imps.hold({ name: 'dev', seconds: 600 });

  const lines = captureImpdLogs();

  await ctx.client.imps.sleep({ name: 'dev', force: true });

  const released = await waitFor(() => {
    const found = ctx.events.find(
      (event) => event.ev === 'ImpChanged' && event.reason === 'released',
    );

    expect(found).toBeDefined();

    return found;
  });

  expect(released).toMatchObject({ detail: { released: 2 } });
  expect(lines).toContain('INFO impd.imps imp=dev a forced sleep or stop ended 2 lease(s)');
});

test('it refuses a renew of a lease a forced sleep ended', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await ctx.client.imps.sleep({ name: 'dev', force: true });

  await expect(
    first.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({
    code: 'LEASE_NOT_HELD',
  });
});

test('it sleeps a held imp on a sleep without force', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 600 });

  const asleep = await ctx.client.imps.sleep({ name: 'dev' });

  expect(asleep.state).toBe('sleeping');
});

test('it stops a held imp and keeps the hold', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 600 });

  const stopped = await ctx.client.imps.stop({ name: 'dev' });

  expect(stopped.state).toBe('stopped');
  expect(stopped.holdUntil).toStrictEqual(new Date(ctx.now() + 600_000));
});

test('it releases the caller’s hold and a legacy one on hold 0, and keeps the others', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });
  const madeA = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });
  const madeB = await ctx.client.tokens.create({ name: 'b', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: madeA.secret,
    fetch: ctx.sendToImpd,
  });

  const second = createImpClient({
    url: 'http://impd.test',
    token: madeB.secret,
    fetch: ctx.sendToImpd,
  });

  await first.imps.hold({ name: 'dev', seconds: 600 });
  await second.imps.hold({ name: 'dev', seconds: 900 });
  await second.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const at = ctx.now();

  await seedLease(ctx.db, {
    impID: created.id,
    principal: 'legacy',
    label: 'hold',
    until: at + 300_000,
  });

  await first.imps.hold({ name: 'dev', seconds: 0 });

  const left = await ctx.impd.governed.features.list.leases.listLeases();

  const callerB = ctx.impd.tokens.authenticate(madeB.secret);

  invariant(callerB);

  expect(left.map((each) => `${each.lease.principal}/${each.lease.label}`)).toStrictEqual([
    `${callerB.id.sub}/hold`,
    `${callerB.id.sub}/job`,
  ]);
});

test('it gives a new token with a deleted token’s name another principal', async () => {
  const ctx = await setupTest();
  const first = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const firstCaller = ctx.impd.tokens.authenticate(first.secret);

  await ctx.client.tokens.remove({ name: 'ci' });

  const second = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const secondCaller = ctx.impd.tokens.authenticate(second.secret);

  invariant(firstCaller);
  invariant(secondCaller);

  expect(secondCaller.id.sub).not.toBe(firstCaller.id.sub);
});

test('it lists a new token with a deleted token’s name none of its leases', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const first = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  await createImpClient({
    url: 'http://impd.test',
    token: first.secret,
    fetch: ctx.sendToImpd,
  }).leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  await ctx.client.tokens.remove({ name: 'ci' });

  const second = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const seen = await createImpClient({
    url: 'http://impd.test',
    token: second.secret,
    fetch: ctx.sendToImpd,
  }).leases.list({});

  expect(seen).toStrictEqual([]);
});

test('it refuses a renew by a new token of a deleted token’s lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const first = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  await createImpClient({
    url: 'http://impd.test',
    token: first.secret,
    fetch: ctx.sendToImpd,
  }).leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  await ctx.client.tokens.remove({ name: 'ci' });

  const second = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const client = createImpClient({
    url: 'http://impd.test',
    token: second.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(
    client.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({
    code: 'LEASE_NOT_HELD',
  });
});

test('it leaves out of a list the imps a limited caller may not reach', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'limited', scope: 'exec', imps: ['dev-*'] });

  const limited = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await ctx.client.leases.acquire({ name: 'prod', label: 'job', ttlSeconds: 60 });
  await limited.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 });

  const all = await limited.leases.list({});

  expect(all.map((lease) => lease.name)).toStrictEqual(['dev-a']);
});

test('it fails a limited caller’s list of the leases of an imp it may not reach as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'limited', scope: 'exec', imps: ['dev-*'] });

  const limited = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(limited.leases.list({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it sleeps a leased imp in the shutdown pass and keeps its lease', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await ctx.impd.imps.sleepAllImps();

  const leases = await ctx.impd.governed.features.list.leases.listLeases();

  expect(ctx.fake.alive.size).toBe(0);
  expect(leases.map((each) => each.lease.label)).toStrictEqual(['job']);
});

test('it names only the protected imps the caller may manage in a RAM refusal', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.imps.sleep({ name: 'dev-a' });

  await createReadyImp(ctx.client, { name: 'dev-b' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.leases.acquire({ name: 'dev-b', label: 'job', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: 'prod', label: 'job', ttlSeconds: 600 });

  const made = await ctx.client.tokens.create({
    name: 'limited',
    scope: 'manage',
    imps: ['dev-*'],
  });

  const limited = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(
    limited.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      budgetMib: 800,
      neededMib: 100,
      protected: [{ name: 'dev-b', ramMib: 300, leased: true, busy: false }],
      protectedHidden: 1,
    },
  });

  const leases = await ctx.client.leases.list({ name: 'dev-a' });

  expect(leases).toStrictEqual([]);
});

test('it names no protected imp to a caller that may not manage one, in a RAM refusal', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.imps.sleep({ name: 'dev-a' });

  await createReadyImp(ctx.client, { name: 'dev-b' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.leases.acquire({ name: 'dev-b', label: 'job', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: 'prod', label: 'job', ttlSeconds: 600 });

  const made = await ctx.client.tokens.create({ name: 'limited', scope: 'exec', imps: ['dev-*'] });

  const limited = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(
    limited.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      budgetMib: 800,
      neededMib: 100,
      protected: [],
      protectedHidden: 2,
    },
  });

  const leases = await ctx.client.leases.list({ name: 'dev-a' });

  expect(leases).toStrictEqual([]);
});

test('it emits the governor’s refusal with every protected imp counted', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.imps.sleep({ name: 'dev-a' });

  await createReadyImp(ctx.client, { name: 'dev-b' });
  await createReadyImp(ctx.client, { name: 'prod' });

  await ctx.client.leases.acquire({ name: 'dev-b', label: 'job', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: 'prod', label: 'job', ttlSeconds: 600 });

  const made = await ctx.client.tokens.create({ name: 'limited', scope: 'exec', imps: ['dev-*'] });

  const limited = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await expect(
    limited.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const decision = await waitFor(() => {
    const found = ctx.events.find(
      (event) => event.ev === 'GovernorDecision' && event.decision === 'refused',
    );

    expect(found).toBeDefined();

    return found;
  });

  expect(decision).toMatchObject({ neededMib: 100, protectedCount: 2 });
});

test('it holds the imp until the longest of its leases ends', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'short', ttlSeconds: 60 });
  await ctx.client.leases.acquire({ name: 'dev', label: 'long', ttlSeconds: 600 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 600_000));
});

test('it moves the imp’s hold out when a renew makes a lease the longest', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'short', ttlSeconds: 60 });
  await ctx.client.leases.acquire({ name: 'dev', label: 'long', ttlSeconds: 600 });
  await ctx.client.leases.renew({ name: 'dev', label: 'short', ttlSeconds: 900 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 900_000));
});

test('it moves the imp’s hold in when the longest lease is released', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'short', ttlSeconds: 900 });
  await ctx.client.leases.acquire({ name: 'dev', label: 'long', ttlSeconds: 600 });
  await ctx.client.leases.release({ name: 'dev', label: 'short' });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 600_000));
});

test('it keeps the imp held by its leases when the caller’s hold is released', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'long', ttlSeconds: 600 });
  await ctx.client.imps.hold({ name: 'dev', seconds: 30 });
  await ctx.client.imps.hold({ name: 'dev', seconds: 0 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 600_000));
});

test('it holds the imp by root’s hold alone after a forced sleep ends its leases', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'long', ttlSeconds: 600 });
  await ctx.client.imps.hold({ name: 'dev', seconds: 30 });
  await ctx.client.imps.sleep({ name: 'dev', force: true });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 30_000));
});

test('it keeps the leases and emits no release when a forced sleep fails', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  ctx.fake.queue('sleep', 'fail');

  await expect(ctx.client.imps.sleep({ name: 'dev', force: true })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  await ctx.client.imps.hold({ name: 'dev', seconds: 0 });

  await waitFor(() => {
    expect(ctx.events).toPartiallyContain({ ev: 'ImpChanged', reason: 'held' });
  });

  const leases = await ctx.client.leases.list({ name: 'dev' });
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(leases.map((lease) => lease.owner.label)).toStrictEqual(['job']);
  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 60_000));
  expect(ctx.events).not.toPartiallyContain({ ev: 'ImpChanged', reason: 'released' });
  expect(ctx.rpcFailures).toMatchObject([{ message: 'snapshot failed' }]);
});

test('it ends every lease on an imp that is stopped by force', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'a', scope: 'exec' });

  const first = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: 'dev', label: 'watch', ttlSeconds: 300 });
  await ctx.client.imps.stop({ name: 'dev', force: true });

  const leases = await ctx.client.leases.list({});

  expect(leases).toStrictEqual([]);
});

test('it answers a sleep of a leased imp the shutdown pass slept', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 600 });
  await ctx.impd.imps.sleepAllImps();

  const asleep = await ctx.client.imps.sleep({ name: 'dev' });

  expect(asleep.state).toBe('sleeping');
});

test('it answers a stop of a stopped imp another owner leases and keeps the lease', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const at = ctx.now();

  await seedLease(ctx.db, {
    impID: created.id,
    principal: 'token:other',
    label: 'job',
    until: at + 600_000,
  });

  const stopped = await ctx.client.imps.stop({ name: 'dev' });
  const leases = await ctx.impd.governed.features.list.leases.listLeases();

  expect(stopped.state).toBe('stopped');
  expect(leases.map((each) => each.lease.principal)).toStrictEqual(['token:other']);
});

test('it emits held on hold 0 even when it releases nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 0 });

  const held = await waitFor(() => {
    const found = ctx.events.filter(
      (event) => event.ev === 'ImpChanged' && event.reason === 'held',
    );

    expect(found).not.toBeEmpty();

    return found;
  });

  expect(held).toMatchObject([{ ev: 'ImpChanged', reason: 'held' }]);
});

test('it names an imp’s lease owners as of the one read that shows the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  ctx.leaseReads.arm();

  const getting = ctx.client.imps.get({ name: 'dev' });

  await ctx.leaseReads.reached;

  await ctx.client.leases.acquire({ name: 'dev', label: 'late', ttlSeconds: 60 });

  ctx.leaseReads.release();

  const imp = await getting;

  expect(imp.leases?.leases.map((lease) => lease.owner.label)).toStrictEqual(['job']);
});

test('it lists a manage token limited to some imps its own leases and leaves out the leases on other imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });
  await createReadyImp(ctx.client, { name: 'prod-a' });

  const mine = await ctx.client.tokens.create({ name: 'mine', scope: 'manage', imps: ['dev-*'] });
  const other = await ctx.client.tokens.create({ name: 'other', scope: 'manage' });

  const scoped = createImpClient({
    url: 'http://impd.test',
    token: mine.secret,
    fetch: ctx.sendToImpd,
  });

  const rival = createImpClient({
    url: 'http://impd.test',
    token: other.secret,
    fetch: ctx.sendToImpd,
  });

  await scoped.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 });
  await rival.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 });
  await rival.leases.acquire({ name: 'prod-a', label: 'job', ttlSeconds: 60 });

  const principal = ctx.impd.tokens.authenticate(mine.secret)?.id.sub;

  invariant(principal !== undefined);

  const seen = await scoped.leases.list({});

  expect(seen).toStrictEqual([
    {
      name: 'dev-a',
      owner: { principal, display: 'mine', label: 'job' },
      until: new Date(ctx.now() + 60_000),
    },
  ]);
});

test('it lists a token limited to some imps its own lease on the imp it may reach, whatever hides a project imp of that name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await seedProjectImp(ctx, { name: 'dev-a', project: 'shop' });
  await createReadyImp(ctx.client, { name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'mine', scope: 'manage', imps: ['dev-*'] });

  const scoped = createImpClient({
    url: 'http://impd.test',
    token: made.secret,
    fetch: ctx.sendToImpd,
  });

  await scoped.leases.acquire({ name: 'dev-a', label: 'job', ttlSeconds: 60 });

  const principal = ctx.impd.tokens.authenticate(made.secret)?.id.sub;

  invariant(principal !== undefined);

  const seen = await scoped.leases.list({});

  expect(seen).toStrictEqual([
    {
      name: 'dev-a',
      owner: { principal, display: 'mine', label: 'job' },
      until: new Date(ctx.now() + 60_000),
    },
  ]);
});

test('it lets an SSH key’s principal release a lease taken under the old key holder string', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const at = ctx.now();

  await seedLease(ctx.db, {
    impID: created.id,
    principal: 'key:SHA256:abc',
    label: 'job',
    until: at + 600_000,
  });

  const released = await ctx.impd.governed.features.list.leases.releaseLease(
    { id: toCoreImpID(created.id), by: 'impd' },
    buildMockLeaseHolder('ssh:SHA256:abc', 'me@desk'),
    'job',
  );

  const left = await ctx.impd.governed.features.list.leases.listLeases();

  expect(released).toBeTrue();
  expect(left).toStrictEqual([]);
});

test('it refuses another principal the release of a lease taken under the old key holder string', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const at = ctx.now();

  await seedLease(ctx.db, {
    impID: created.id,
    principal: 'key:SHA256:abc',
    label: 'job',
    until: at + 600_000,
  });

  const released = await ctx.impd.governed.features.list.leases.releaseLease(
    { id: toCoreImpID(created.id), by: 'impd' },
    buildMockLeaseHolder('ssh:SHA256:other', 'other'),
    'job',
  );

  const left = await ctx.impd.governed.features.list.leases.listLeases();

  expect(released).toBeFalse();
  expect(left).toHaveLength(1);
});

test('it renews a lease taken under the old key holder string for the same key without a second lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const at = ctx.now();

  await seedLease(ctx.db, {
    impID: created.id,
    principal: 'key:SHA256:abc',
    label: 'job',
    until: at + 60_000,
  });

  await ctx.impd.governed.features.list.leases.acquireLease(
    { id: toCoreImpID(created.id), by: 'impd' },
    buildMockLeaseHolder('ssh:SHA256:abc', 'me@desk'),
    'job',
    600,
  );

  const left = await ctx.impd.governed.features.list.leases.listLeases();

  expect(left.map((each) => each.lease.principal)).toStrictEqual(['key:SHA256:abc']);
});

test.each([
  { title: 'a tagged node whose stable ID is 42', sub: 'tailnet-node:42', isReleased: true },
  { title: 'a tailnet user whose login is 42', sub: 'tailnet:42', isReleased: false },
])(
  'it lets only the tagged node release its lease stored under tailnet:42, when asked by $title',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const created = await createReadyImp(ctx.client, { name: 'dev' });

    const at = ctx.now();

    await seedLease(ctx.db, {
      impID: created.id,
      principal: 'tailnet:42',
      label: 'job',
      until: at + 600_000,
    });

    const released = await ctx.impd.governed.features.list.leases.releaseLease(
      { id: toCoreImpID(created.id), by: 'impd' },
      buildMockLeaseHolder(row.sub, 'runner'),
      'job',
    );

    expect(released).toBe(row.isReleased);
  },
);

test('it stores the lease of a tagged node whose stable ID is 42 under the string an older impd matches', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.governed.features.list.leases.acquireLease(
    { id: toCoreImpID(created.id), by: 'impd' },
    buildMockLeaseHolder('tailnet-node:42', 'runner'),
    'job',
    600,
  );

  const leases = await ctx.impd.governed.features.list.leases.listLeases();

  expect(leases.map((each) => each.lease.principal)).toStrictEqual(['tailnet:42']);
});

test('it stamps the activity of a lease acquire with the clock', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.advance(20_000);

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 1, 12) + 20_000));
});

test('it stamps the activity of a hold with the clock', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.advance(20_000);

  await ctx.client.imps.hold({ name: 'dev', seconds: 600 });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 1, 12) + 20_000));
});

test('it keeps when a lease was taken when its holder takes it again', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  ctx.advance(30_000);

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const listed = await ctx.impd.governed.features.list.leases.listLeases();

  expect(listed.map((each) => [each.lease.createdAt, each.lease.until])).toStrictEqual([
    [Date.UTC(2026, 9, 1, 12), Date.UTC(2026, 9, 1, 12) + 90_000],
  ]);
});

test('it takes an ended lease anew, with a new start', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  ctx.advance(61_000);

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 10 });

  const listed = await ctx.impd.governed.features.list.leases.listLeases();

  expect(listed.map((each) => each.lease.createdAt)).toStrictEqual([
    Date.UTC(2026, 9, 1, 12) + 61_000,
  ]);
});

test('it holds the imp past every end for a lease with no end', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await seedLease(ctx.db, { impID: created.id, principal: 'token:other', until: null });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 3600 });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.holdUntil).toStrictEqual(new Date(8_640_000_000_000_000));
});

test('it emits nothing for a renew', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const head = await ctx.db.log.readHead();

  await ctx.client.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 120 });

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([]);
});

test('it emits nothing for a release that releases nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const head = await ctx.db.log.readHead();

  await ctx.client.leases.release({ name: 'dev', label: 'job' });

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([]);
});

test('it still lists the imp and its leases after a hold past the last time a date holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 9_000_000_000_000 });

  const imps = await ctx.client.imps.list();
  const leases = await ctx.client.leases.list({});

  expect({
    held: imps.map((imp) => imp.holdUntil),
    ends: leases.map((lease) => lease.until),
  }).toStrictEqual({
    held: [new Date(8_640_000_000_000_000)],
    ends: [new Date(8_640_000_000_000_000)],
  });
});

test('it takes an imp’s leases with the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await ctx.client.imps.remove({ name: 'dev' });

  const rows = await ctx.db.selectFrom('imp_leases').selectAll().execute();

  expect(rows).toStrictEqual([]);
});
