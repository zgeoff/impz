import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { RPCHandler } from '@orpc/server/fetch';
import { isRecord, toSettledResult } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../core/rows/list-imps';
import { buildRefused, isRefused } from '../../core/tables/refused';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { buildStubRestic } from '../../test-utils/features/build-stub-restic';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/features/create-move-hosts';
import { createStubResticCommand } from '../../test-utils/features/create-stub-restic-command';
import { NOTHING_LEFT, readMoveLeftovers } from '../../test-utils/features/read-move-leftovers';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { seedImpClaim } from '../../test-utils/platform/seed-imp-claim';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { waitForInterruption } from '../../test-utils/platform/wait-for-interruption';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildHostFault } from './test-utils/build-host-fault';
import { createLeaseReadGate } from './test-utils/create-lease-read-gate';
import { seedStoredLeases } from './test-utils/seed-leases';
import type { Principal } from './types';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const reads = createLeaseReadGate();

  onTestFinished(reads.release);

  const harness = await startTestImpd(stack, {
    ...options,
    env: { ...readImpEnv(), ...options.env },
    frozenClockMs: Date.UTC(2026, 0, 1),
    wrapDatabase: (db) => {
      const withReadGate = Object.assign(db.withPlugin(reads.plugin), { log: db.log });

      return options.wrapDatabase?.(withReadGate) ?? withReadGate;
    },
  });

  const events: Parameters<Parameters<typeof harness.imps.events.subscribe>[0]>[0][] = [];

  stack.defer(
    harness.imps.events.subscribe((event) => {
      events.push(event);
    }),
  );

  const readLeaseRows = (id: string) =>
    harness.db
      .selectFrom('imp_leases')
      .select(['label', 'until'])
      .where('imp_id', '=', id)
      .orderBy('label')
      .execute();

  const readRelease = async (id: string, after: number) => {
    const logged = await harness.db.log.readAfter(after, 1000);

    invariant(logged.kind === 'events');

    return {
      rows: await readLeaseRows(id),
      releases: logged.events.flatMap((event) =>
        event.ev === 'ImpChanged' && event.imp.id === id && event.reason === 'released'
          ? [event.detail?.released]
          : [],
      ),
      logs: harness.logs.filter((line) => line.includes('a forced sleep or stop ended')),
    };
  };

  const observeSilentAgent = async (id: string) => {
    const held = await harness.imps.withImpId(id, (locked) => Promise.resolve(locked));

    const imp = requireAnswer(held);
    const watchdog = harness.impd.watchdog;

    invariant(imp && watchdog);

    watchdog.follow(imp, { kind: 'silent' });
    harness.advance(11_000);
    harness.fake.queue('agentReady', 'fail', 'fail');
    watchdog.follow(imp, { kind: 'silent' });

    await watchdog.settle();
  };

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  return Object.assign(harness, {
    stack,
    events,
    observeSilentAgent,
    readFault: async (id: string) => {
      const [ended] = await harness.impd.tableCore.readViewImps([id]);

      return {
        state: ended?.state,
        fault: ended?.hasHostFaultHold,
        boot: ended?.hostFaultBootID,
        rows: await readLeaseRows(id),
      };
    },
    readLeaseRows,
    readRelease,
    sendToImpd,
    gate: reads.gate,
    reached: reads.reached,
    release: reads.release,
    buildCaller: (sub: string, display: string, overrides: Partial<Principal> = {}) => {
      const handler = new RPCHandler(harness.impd.api.router);

      const principal: Principal = {
        id: { iss: 'host:testing', sub },
        kind: 'tailnet',
        display,
        leaseDisplay: display,
        credentialId: sub,
        revokedBy: [],
        imageRefPrefix: null,
        grants: [{ scope: 'exec', on: 'all' }],
        grantable: [],
        expiresAt: null,
        impId: null,
        canOwn: true,
        ...overrides,
      };

      return createImpClient({
        url: 'http://impd.test',
        token: TEST_TOKEN,
        fetch: async (request) => {
          const result = await handler.handle(request, {
            prefix: '/rpc',
            context: { principal, ends: null },
          });

          invariant(result.matched);

          return result.response;
        },
      });
    },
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

test.each([{}, { name: 'dev' }])(
  'it refuses a waiting lease list after the token is removed (%p)',
  async (input) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev' });

    const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

    const client = createImpClient({
      url: 'http://impd.test',
      token: token.secret,
      fetch: ctx.sendToImpd,
    });

    await client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

    ctx.gate.armed = true;

    const outcome = Promise.allSettled([client.leases.list(input)]);

    await ctx.reached;

    await ctx.client.tokens.remove({ name: 'worker' });

    ctx.release();

    const [settled] = await outcome;

    expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHORIZED' } });
  },
);

test.each([{}, { name: 'dev' }])(
  'it refuses a waiting lease list when the removed token ID is restored (%p)',
  async (input) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev' });

    const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

    const client = createImpClient({
      url: 'http://impd.test',
      token: token.secret,
      fetch: ctx.sendToImpd,
    });

    await client.leases.acquire({ name: 'dev', label: 'own', ttlSeconds: 60 });

    const caller = ctx.impd.tokens.authenticate(token.secret);

    invariant(caller);

    ctx.gate.armed = true;

    const outcome = Promise.allSettled([client.leases.list(input)]);

    await ctx.reached;

    await ctx.client.tokens.remove({ name: 'worker' });

    const restored = await ctx.impd.tokens.createRestored(
      [
        {
          id: caller.credentialId,
          name: 'worker',
          secretHash: 'ab'.repeat(32),
          scope: 'exec',
          imps: null,
          grants: [{ scope: 'exec', on: 'all' }],
          grantable: [],
          imageRefPrefix: null,
          createdAt: new Date(ctx.now()),
        },
      ],
      [],
    );

    ctx.release();

    const [settled] = await outcome;

    expect([restored, settled]).toMatchObject([
      { restored: ['worker'], skipped: [] },
      { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    ]);
  },
);

test('it answers a waiting lease list after the token loses a grantable secret', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'archive', kind: 'npm', value: 'npm_fixture_archive' });

  const token = await ctx.client.tokens.create({
    name: 'worker',
    scope: 'manage',
    imps: ['dev'],
    grantable: ['archive'],
  });

  const client = createImpClient({
    url: 'http://impd.test',
    token: token.secret,
    fetch: ctx.sendToImpd,
  });

  await ctx.client.leases.acquire({ name: 'dev', label: 'other', ttlSeconds: 60 });

  const own = await client.leases.acquire({ name: 'dev', label: 'own', ttlSeconds: 60 });

  ctx.gate.armed = true;

  const listing = client.leases.list({ name: 'dev' });

  await ctx.reached;

  await ctx.client.tokens.update({ name: 'worker', grantable: [] });

  ctx.release();

  const leases = await listing;

  expect(leases).toStrictEqual([own]);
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

  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  const page = await ctx.client.events.list({ after: seen.after, logID: seen.logID });

  const held = page.events.find((event) => event.ev === 'ImpChanged' && event.reason === 'held');

  invariant(held?.ev === 'ImpChanged');

  expect(held.imp.leases).toStrictEqual({ leases: [], otherCount: 1 });
});

test('it counts the leases in a snapshot and an event, and lists them in imps.get', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const before = await ctx.client.events.snapshot();
  const lease = await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  const page = await ctx.client.events.list(before.position);
  const snapshot = await ctx.client.events.snapshot();
  const shown = await ctx.client.imps.get({ name: 'dev' });

  const held = page.events.find((event) => event.ev === 'ImpChanged' && event.reason === 'held');

  invariant(held?.ev === 'ImpChanged');

  const views = [held.imp, ...snapshot.imps, shown];
  const counted = { leases: { leases: [], otherCount: 1 }, holdUntil: lease.until };

  expect(
    views.map((imp) => ({ leases: imp.leases, holdUntil: imp.holdUntil ?? null })),
  ).toStrictEqual([counted, counted, { ...counted, leases: { leases: [lease], otherCount: 0 } }]);
});

test('it resumes from a legacy hold without replaying the core twin', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const before = await ctx.client.events.snapshot();

  const seen = before.position;

  await ctx.client.leases.acquire({ name: imp.id, label: 'job', ttlSeconds: 60 });

  const first = await ctx.client.events.stream({ after: seen.after, logID: seen.logID });
  const firstStep = await first.next();

  await first.return?.();

  invariant(firstStep.done === false && firstStep.value.ev === 'ImpChanged');

  const held = firstStep.value;
  const cursor = { after: held.seq, logID: held.logID };

  const afterHold = await ctx.client.events.list(cursor);

  await ctx.client.leases.release({ name: imp.id, label: 'job' });

  const resumed = await ctx.client.events.stream(cursor);
  const nextStep = await resumed.next();

  await resumed.return?.();

  invariant(nextStep.done === false && nextStep.value.ev === 'ImpChanged');

  const released = nextStep.value;

  expect({
    hold: [held.imp.id, held.reason],
    afterHold: afterHold.events,
    after: afterHold.after,
    release: [released.imp.id, released.reason],
    advanced: released.seq > afterHold.after,
  }).toStrictEqual({
    hold: [imp.id, 'held'],
    afterHold: [],
    after: held.seq,
    release: [imp.id, 'held'],
    advanced: true,
  });
});

test('it returns the restored imp without a lease summary when the joined read times out', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'elm' });

  await ctx.client.checkpoints.create({ name: 'elm', label: 'seed' });

  ctx.gate.armed = true;

  const restoring = ctx.client.checkpoints.restore({ name: 'elm', checkpoint: 'seed' });

  await ctx.reached;

  ctx.advance(2000);
  ctx.release();

  const restored = await restoring;

  // the jump of the clock can also end the read of another feature that is still under way
  expect(restored.missing).toContain('leases');
  expect([restored.name, Object.hasOwn(restored, 'leases')]).toStrictEqual(['elm', false]);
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
    cause: { response: { status: 409 } },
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
    cause: { response: { status: 409 } },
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

test('it shows a caller its own leases in LEASED, and counts the others', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const own = ctx.buildCaller('tailnet-node:nA', 'laptop');
  const other = ctx.buildCaller('tailnet-node:nB', 'phone');

  const lease = await own.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  await other.leases.acquire({ name: 'dev', label: 'watch', ttlSeconds: 60 });

  await expect(own.imps.stop({ name: 'dev' })).rejects.toMatchObject({
    code: 'LEASED',
    data: { leases: [lease], otherCount: 1 },
  });
});

test('it names every holder in LEASED to a caller that manages the host', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const first = ctx.buildCaller('tailnet-node:nA', 'laptop');
  const second = ctx.buildCaller('tailnet-node:nB', 'phone');

  const job = await first.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });

  ctx.advance(1000);

  const watch = await second.leases.acquire({ name: 'dev', label: 'watch', ttlSeconds: 60 });

  await expect(ctx.client.imps.stop({ name: 'dev' })).rejects.toMatchObject({
    code: 'LEASED',
    data: { leases: [job, watch], otherCount: 0 },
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
    cause: { response: { status: 409 } },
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

  const lines = ctx.logs;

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

test('it gives one reason for a hold, and one for the leases that a forced stop ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const after = await ctx.db.log.readHead();

  await ctx.client.imps.hold({ name: 'dev', seconds: 60 });
  await ctx.client.imps.stop({ name: 'dev', force: true });
  await ctx.client.imps.start({ name: 'dev' });
  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 });
  await ctx.client.imps.stop({ name: 'dev', force: true });

  const logged = await ctx.db.log.readAfter(after, 1000);

  invariant(logged.kind === 'events');

  const reasons = logged.events.flatMap((event) =>
    event.ev === 'ImpChanged' ? [event.reason] : [],
  );

  expect(reasons).toStrictEqual(['held', 'stopped', 'booted', 'held', 'stopped', 'released']);
});

test.each(['sleep', 'stop'] as const)(
  'it refuses a renew of a lease a forced %s ended',
  async (command) => {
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
    await ctx.client.imps[command]({ name: 'dev', force: true });

    await expect(
      first.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 60 }),
    ).rejects.toMatchObject({
      code: 'LEASE_NOT_HELD',
      cause: { response: { status: 409 } },
    });
  },
);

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

  await seedStoredLeases(ctx, [
    {
      imp_id: created.id,
      principal: 'legacy',
      label: 'hold',
      display: 'old',
      until: new Date(at + 300_000).getTime(),
      created_at: at,
    },
  ]);

  await first.imps.hold({ name: 'dev', seconds: 0 });

  const left = await ctx.client.leases.list({ name: 'dev' });

  const callerB = ctx.impd.tokens.authenticate(madeB.secret);

  invariant(callerB);

  expect(left.map((lease) => `${lease.owner.principal}/${lease.owner.label}`)).toStrictEqual([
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
    cause: { response: { status: 409 } },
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

  const leases = await ctx.client.leases.list({ name: 'dev' });

  expect(ctx.fake.alive.size).toBe(0);
  expect(leases.map((lease) => lease.owner.label)).toStrictEqual(['job']);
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

test('it counts only leases still blocking when a forced stop finishes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'grove' });

  await ctx.client.leases.acquire({ name: 'grove', label: 'short', ttlSeconds: 60 });
  await ctx.client.leases.acquire({ name: 'grove', label: 'long', ttlSeconds: 600 });
  await ctx.client.imps.hold({ name: 'grove', seconds: 300 });

  const gate = ctx.fake.hold('stop');
  const stopping = ctx.client.imps.stop({ name: 'grove', force: true });

  await gate.reached;

  ctx.advance(60_000);
  gate.release();

  const stopped = await stopping;

  const released = await waitFor(() => {
    const found = ctx.events.find(
      (event) => event.ev === 'ImpChanged' && event.reason === 'released',
    );

    expect(found).toBeDefined();

    return found;
  });

  expect(released).toMatchObject({ detail: { released: 1 } });
  expect(stopped.holdUntil).toStrictEqual(new Date(ctx.now() + 240_000));
});

test('it keeps the blocker when the VM fails to stop by force', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'grove' });

  await ctx.client.leases.acquire({ name: 'grove', label: 'job', ttlSeconds: 600 });

  ctx.fake.queue('stop', 'fail');

  await expect(ctx.client.imps.stop({ name: 'grove', force: true })).rejects.toThrow();

  const leases = await ctx.client.leases.list({ name: 'grove' });

  expect(leases.map((lease) => lease.owner.label)).toStrictEqual(['job']);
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

  await seedStoredLeases(ctx, [
    {
      imp_id: created.id,
      principal: 'token:other',
      label: 'job',
      display: 'old',
      until: new Date(at + 600_000).getTime(),
      created_at: at,
    },
  ]);

  const stopped = await ctx.client.imps.stop({ name: 'dev' });
  const leases = await ctx.client.leases.list({ name: 'dev' });

  expect(stopped.state).toBe('stopped');
  expect(leases.map((lease) => lease.owner.principal)).toStrictEqual(['token:other']);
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

  ctx.gate.armed = true;

  const getting = ctx.client.imps.get({ name: 'dev' });

  await ctx.reached;

  await ctx.client.leases.acquire({ name: 'dev', label: 'late', ttlSeconds: 60 });

  ctx.release();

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

  await createReadyImp(ctx.client, { name: 'dev-a', project: 'shop' });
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

  await seedStoredLeases(ctx, [
    {
      imp_id: created.id,
      principal: 'key:SHA256:abc',
      label: 'job',
      display: 'old',
      until: new Date(at + 600_000).getTime(),
      created_at: at,
    },
  ]);

  const result = await ctx
    .buildCaller('ssh:SHA256:abc', 'me@desk', { kind: 'ssh' })
    .leases.release({ name: 'dev', label: 'job' });

  const left = await ctx.client.leases.list({ name: 'dev' });

  expect(result.released).toBeTrue();
  expect(left).toStrictEqual([]);
});

test('it refuses another principal the release of a lease taken under the old key holder string', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const at = ctx.now();

  await seedStoredLeases(ctx, [
    {
      imp_id: created.id,
      principal: 'key:SHA256:abc',
      label: 'job',
      display: 'old',
      until: new Date(at + 600_000).getTime(),
      created_at: at,
    },
  ]);

  const result = await ctx
    .buildCaller('ssh:SHA256:other', 'other', { kind: 'ssh' })
    .leases.release({ name: 'dev', label: 'job' });

  const left = await ctx.client.leases.list({ name: 'dev' });

  expect(result.released).toBeFalse();
  expect(left).toHaveLength(1);
});

test('it renews a lease taken under the old key holder string for the same key without a second lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const at = ctx.now();

  await seedStoredLeases(ctx, [
    {
      imp_id: created.id,
      principal: 'key:SHA256:abc',
      label: 'job',
      display: 'old',
      until: new Date(at + 60_000).getTime(),
      created_at: at,
    },
  ]);

  await ctx
    .buildCaller('ssh:SHA256:abc', 'me@desk', { kind: 'ssh' })
    .leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 600 });

  const left = await ctx.client.leases.list({ name: 'dev' });

  expect(left.map((lease) => lease.owner.principal)).toStrictEqual(['key:SHA256:abc']);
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

    await seedStoredLeases(ctx, [
      {
        imp_id: created.id,
        principal: 'tailnet:42',
        label: 'job',
        display: 'old',
        until: new Date(at + 600_000).getTime(),
        created_at: at,
      },
    ]);

    const result = await ctx
      .buildCaller(row.sub, 'runner')
      .leases.release({ name: 'dev', label: 'job' });

    expect(result.released).toBe(row.isReleased);
  },
);

test('it stores the lease of a tagged node whose stable ID is 42 under the string an older impd matches', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx
    .buildCaller('tailnet-node:42', 'runner')
    .leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 600 });

  const leases = await ctx.client.leases.list({ name: 'dev' });

  expect(leases.map((lease) => lease.owner.principal)).toStrictEqual(['tailnet:42']);
});

test('it stamps the activity of a lease acquire with the clock', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.advance(20_000);

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 1, 12) + 20_000));
});

test('it stamps the activity of a hold with the clock', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.advance(20_000);

  await ctx.client.imps.hold({ name: 'dev', seconds: 600 });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 1, 12) + 20_000));
});

test('it keeps an idle imp awake for a live lease, and lets it sleep after the release', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 3600 });

  ctx.advance(300_000);

  await ctx.impd.idle.runCheck();

  const leased = await ctx.client.imps.get({ name: 'dev' });

  await ctx.client.leases.release({ name: 'dev', label: 'job' });

  ctx.advance(60_000);

  await ctx.impd.idle.runCheck();

  const released = await ctx.client.imps.get({ name: 'dev' });

  expect([leased.state, released.state]).toStrictEqual(['running', 'sleeping']);
});

test('it keeps an idle imp awake for a live hold, and lets it sleep after hold 0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 3600 });

  ctx.advance(300_000);

  await ctx.impd.idle.runCheck();

  const held = await ctx.client.imps.get({ name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 0 });

  ctx.advance(60_000);

  await ctx.impd.idle.runCheck();

  const released = await ctx.client.imps.get({ name: 'dev' });

  expect([held.state, released.state]).toStrictEqual(['running', 'sleeping']);
});

test('it gives the caller ten seconds after a wake that took twelve seconds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.sleep({ name: 'pine' });

  const gate = ctx.fake.hold('wake');
  const acquiring = ctx.client.leases.acquire({ name: 'pine', label: 'job', ttlSeconds: 10 });

  await gate.reached;

  ctx.advance(12_000);
  gate.release();

  const lease = await acquiring;

  expect(lease.until).toStrictEqual(new Date(ctx.now() + 10_000));
});

test('it keeps a hold if memory admission refuses the wake', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '800');
  updateEnv('IMP_DEFAULT_MEMORY_MIB', '512');

  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.sleep({ name: 'pine' });

  await createReadyImp(ctx.client, { name: 'birch' });
  await createReadyImp(ctx.client, { name: 'spruce' });

  await ctx.client.leases.acquire({ name: 'birch', label: 'job', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: 'spruce', label: 'job', ttlSeconds: 600 });

  await expect(ctx.client.imps.hold({ name: 'pine', seconds: 60 })).rejects.toMatchObject({
    code: 'RAM_BUDGET_EXCEEDED',
  });

  const rows = await ctx.client.leases.list({ name: 'pine' });

  expect(rows.map((row) => row.owner.label)).toStrictEqual(['hold']);
});

test('it names the node as the lease holder even when its login differs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  const client = ctx.buildCaller('tailnet:owner', 'owner', { leaseDisplay: 'runner' });

  const lease = await client.leases.acquire({ name: 'pine', label: 'work', ttlSeconds: 10 });

  expect(lease).toStrictEqual({
    name: 'pine',
    owner: { principal: 'tailnet-user:owner', display: 'runner', label: 'work' },
    until: new Date(ctx.now() + 10_000),
  });
});

test('it refuses an unstable holder before taking the turn', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  const client = ctx.buildCaller('tailnet-node:runner', 'runner', { canOwn: false });

  await expect(
    client.leases.acquire({ name: 'pine', label: 'work', ttlSeconds: 10 }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'tailnet runner has no stable identity, so it cannot hold a lease; use a token',
  });
});

test('it removes both stored forms of a service holder while others stay', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  const input = {
    imp_id: imp.id,
    label: 'work',
    display: 'batch',
    until: null,
    created_at: ctx.now(),
  };

  await seedStoredLeases(ctx, [
    { ...input, principal: 'batch' },
    { ...input, principal: 'service:batch' },
    { ...input, principal: 'service:other' },
  ]);

  const client = ctx.buildCaller('service:batch', 'batch', { kind: 'service' });

  await client.leases.release({ name: 'pine', label: 'work' });

  const left = await ctx.client.leases.list({ name: imp.id });

  expect(left.map((row) => row.owner.principal)).toStrictEqual(['service:other']);
});

test('it shows a host manager the migrated hold alongside another holder’s lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });
  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  await seedStoredLeases(ctx, [
    {
      imp_id: imp.id,
      principal: 'legacy',
      label: 'hold',
      display: 'old',
      until: null,
      created_at: ctx.now() - 1,
    },
  ]);

  const other = await ctx
    .buildClient(token.secret)
    .leases.acquire({ name: imp.id, label: 'work', ttlSeconds: 60 });

  const shown = await ctx.client.imps.get({ name: imp.id });

  expect(shown.leases).toStrictEqual({
    leases: [
      { name: 'pine', owner: { principal: 'legacy', display: 'old', label: 'hold' }, until: null },
      other,
    ],
    otherCount: 0,
  });
});

test('it keeps the migrated hold private from a service named legacy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  await seedStoredLeases(ctx, [
    {
      imp_id: imp.id,
      principal: 'legacy',
      label: 'hold',
      display: 'old',
      until: null,
      created_at: ctx.now(),
    },
  ]);

  const client = ctx.buildCaller('service:legacy', 'legacy', { kind: 'service' });

  const listed = await client.leases.list({ name: imp.id });
  const released = await client.leases.release({ name: 'pine', label: 'hold' });
  const visible = await client.imps.get({ name: 'pine' });

  expect({ listed, released, summary: visible.leases }).toStrictEqual({
    listed: [],
    released: { released: false },
    summary: { leases: [], otherCount: 1 },
  });
});

test('it returns the joined imp after setting a hold and lets the caller release the hold by label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });
  const held = await ctx.client.imps.hold({ name: 'pine', seconds: 60 });
  const view = await ctx.client.imps.get({ name: imp.id });
  const listed = await ctx.client.leases.list({ name: imp.id, label: 'hold' });
  const released = await ctx.client.leases.release({ name: imp.id, label: 'hold' });

  const hold = {
    name: 'pine',
    owner: { principal: expect.any(String), display: expect.any(String), label: 'hold' },
    until: new Date(ctx.now() + 60_000),
  };

  expect({ held, listed, summary: view.leases, released }).toStrictEqual({
    held: view,
    listed: [hold],
    summary: { leases: [hold], otherCount: 0 },
    released: { released: true },
  });
});

test('it refuses to renew a hold by label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.hold({ name: 'pine', seconds: 60 });

  await expect(
    ctx.client.leases.renew({ name: 'pine', label: 'hold', ttlSeconds: 10 }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it hides a claimed imp from a host manager by ID and name and in unfiltered lists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'work', ttlSeconds: 60 });

  await updateImpMove(ctx.db, imp.id, 'receiving');

  await expect(ctx.client.leases.list({ name: imp.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  await expect(ctx.client.leases.list({ name: 'pine' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  const listed = await ctx.client.leases.list({});

  expect(listed).toStrictEqual([]);
});

test('it refuses the lease list on a visible imp outside the caller’s exec grants', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  const client = ctx.buildCaller('tailnet-node:runner', 'runner', {
    grants: [
      { scope: 'read', on: 'all' },
      { scope: 'exec', on: { names: ['bay'] } },
    ],
  });

  await expect(client.leases.list({ name: imp.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('it counts the leases of others for a manager limited to some imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'work', ttlSeconds: 60 });

  const client = ctx.buildCaller('tailnet-node:runner', 'runner', {
    grants: [{ scope: 'manage', on: { names: ['pine'] } }],
  });

  const shown = await client.imps.get({ name: imp.id });

  expect(shown.leases).toStrictEqual({ leases: [], otherCount: 1 });
});

test('it shows a key its lease under the original stored principal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  await seedStoredLeases(ctx, [
    {
      imp_id: imp.id,
      principal: 'key:SHA256:abc',
      label: 'work',
      display: 'office',
      until: null,
      created_at: ctx.now(),
    },
  ]);

  const client = ctx.buildCaller('ssh:SHA256:abc', 'office', { kind: 'ssh' });

  const shown = await client.imps.get({ name: imp.id });

  expect(shown.leases).toStrictEqual({
    leases: [
      {
        name: 'pine',
        owner: { principal: 'key:SHA256:abc', label: 'work', display: 'office' },
        until: null,
      },
    ],
    otherCount: 0,
  });
});

test('it counts its own lease as another holder’s when the caller has no stable identity', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  await seedStoredLeases(ctx, [
    {
      imp_id: imp.id,
      principal: 'tailnet:runner',
      label: 'work',
      display: 'runner',
      until: null,
      created_at: ctx.now(),
    },
  ]);

  const client = ctx.buildCaller('tailnet-node:runner', 'runner', { canOwn: false });

  const shown = await client.imps.get({ name: imp.id });

  expect(shown.leases).toStrictEqual({ leases: [], otherCount: 1 });
});

test('#leases.acquire reaches an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const seeded = await createReadyImp(ctx.client, {
    name: 'pr-142',
    project: 'shop',
  });

  const acquired = await ctx.client.leases.acquire({
    name: 'shop/pr-142',
    label: 'build',
    ttlSeconds: 60,
  });

  const held = await ctx.client.leases.list({ name: seeded.id });

  expect(acquired).toStrictEqual({
    name: 'pr-142',
    owner: { principal: expect.any(String), display: expect.any(String), label: 'build' },
    until: expect.any(Date),
  });

  expect(held).toStrictEqual([acquired]);
});

test('it refuses an acquire when a token disappears during wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.sleep({ name: 'pine' });

  const made = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  const client = ctx.buildClient(made.secret);
  const gate = ctx.fake.hold('wake');
  const acquiring = client.leases.acquire({ name: 'pine', label: 'work', ttlSeconds: 60 });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'worker' });

  gate.release();

  await expect(acquiring).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const rows = await ctx.client.leases.list({ name: 'pine' });

  expect(rows).toStrictEqual([]);
});

test('it ends a lease once its clock passes the lease end', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });

  const held = await ctx.client.leases.list({});

  ctx.advance(30_001);

  const left = await ctx.client.leases.list({});

  expect(held.map((lease) => lease.owner.label)).toStrictEqual(['job']);
  expect(left).toStrictEqual([]);
});

test('it stamps a lease end from the daemon’s wall clock', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const started = ctx.now();

  const acquired = await ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 30 });

  expect(acquired.until?.getTime()).toBeWithin(started + 30_000, ctx.now() + 30_001);
});

test('it removes its rows when the imp is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'job', ttlSeconds: 30 });
  await ctx.client.imps.remove({ name: imp.id });

  const rows = await ctx.db
    .selectFrom('imp_leases')
    .select('label')
    .where('imp_id', '=', imp.id)
    .execute();

  expect(rows).toStrictEqual([]);
});

test('it wakes a sleeping imp it holds, until the hold ends', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const held = await ctx.client.imps.hold({ name: 'dev', seconds: 60 });

  expect(held.state).toBe('running');
  expect(held.holdUntil?.getTime()).toBe(ctx.now() + 60_000);
});

test('it releases a hold with seconds 0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.hold({ name: 'dev', seconds: 60 });

  const released = await ctx.client.imps.hold({ name: 'dev', seconds: 0 });

  expect(released.holdUntil).toBeUndefined();
});

test('it refuses a lease acquire on a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: imp.id });

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(
    ctx.client.leases.acquire({ name: 'dev', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({ code: 'MOVING' });
});

test('it refuses a lease renew on a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: imp.id });

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(
    ctx.client.leases.renew({ name: 'dev', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({ code: 'MOVING' });
});

test('it refuses a lease release on a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: imp.id });

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(ctx.client.leases.release({ name: 'dev', label: 'job' })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it refuses a hold on a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: imp.id });

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(ctx.client.imps.hold({ name: 'dev', seconds: 60 })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it commits a claim owner’s forced stop with its lease cleanup', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('work-item');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const written = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'The imp is held.'),
      }),
    );

    invariant(!isRefused(written));
  });

  await ctx.imps.withImpId(
    imp.id,
    async (held) => {
      invariant(held);

      await ctx.imps.haltImp(held, 'forced');
    },
    { token },
  );

  const stopped = await ctx.client.imps.get({ name: imp.id });
  const leases = await ctx.client.leases.list({ name: imp.id });

  expect({ state: stopped.state, labels: leases.map((row) => row.owner.label) }).toStrictEqual({
    state: 'stopped',
    labels: ['hold'],
  });
});

test('it reports only the moving imp’s live leases and holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'grove' });
  const other = await createReadyImp(ctx.client, { name: 'coast' });

  await ctx.client.leases.acquire({ name: other.id, label: 'other', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: imp.id, label: 'live', ttlSeconds: 600 });
  await ctx.client.leases.acquire({ name: imp.id, label: 'short', ttlSeconds: 60 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  ctx.advance(61_000);

  const leases = ctx.impd.parts.find((part) => part.name === 'leases');

  invariant(leases?.readMoveOmission);

  const omission = await leases.readMoveOmission(imp.id);

  expect(omission).toStrictEqual({ count: 2, what: 'lease(s)' });
});

test.each([
  {
    command: 'stop',
    kind: 'imp.stop',
    step: 'stop',
    state: 'stopped',
    moment: 'before-commit',
    cutState: 'running',
    cutReleased: [],
    cutLabels: ['build', 'hold'],
    logs: 1,
  },
  {
    command: 'stop',
    kind: 'imp.stop',
    step: 'stop',
    state: 'stopped',
    moment: 'after-commit',
    cutState: 'stopped',
    cutReleased: [1],
    cutLabels: ['hold'],
    logs: 0,
  },
  {
    command: 'sleep',
    kind: 'vm.forced-sleep',
    step: 'commitMemory',
    state: 'sleeping',
    moment: 'before-commit',
    cutState: 'running',
    cutReleased: [],
    cutLabels: ['build', 'hold'],
    logs: 1,
  },
  {
    command: 'sleep',
    kind: 'vm.forced-sleep',
    step: 'commitMemory',
    state: 'sleeping',
    moment: 'after-commit',
    cutState: 'sleeping',
    cutReleased: [1],
    cutLabels: ['hold'],
    logs: 0,
  },
] as const)(
  'it commits lease cleanup once when a forced $command is interrupted $moment',
  async (row) => {
    const killer = buildOperationKiller({
      moment: row.moment,
      stopAt: 1,
      step: { kind: row.kind, name: row.step },
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'willow' });

    await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });

    const holdUntil = ctx.now() + 600_000;

    await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

    const head = await ctx.db.log.readHead();

    const stopping = ctx.client.imps[row.command]({ name: imp.id, force: true });

    await waitForInterruption(killer.stopped, stopping);

    const cut = await ctx.readRelease(imp.id, head);
    const [cutImp] = await ctx.impd.tableCore.readViewImps([imp.id]);

    expect({
      state: cutImp?.state,
      labels: cut.rows.map((lease) => lease.label),
      releases: cut.releases,
      logs: cut.logs,
    }).toStrictEqual({
      state: row.cutState,
      labels: [...row.cutLabels],
      releases: [...row.cutReleased],
      logs: [],
    });

    await ctx.restartImpd();
    await ctx.restartImpd();

    const [work] = await readOperationsOfKind(ctx.db, row.kind);
    const ended = await ctx.readRelease(imp.id, head);
    const result = await ctx.client.imps.get({ name: imp.id });

    expect({
      work: work?.state,
      state: result.state,
      holdUntil: result.holdUntil,
      rows: ended.rows,
      releases: ended.releases,
    }).toStrictEqual({
      work: 'succeeded',
      state: row.state,
      holdUntil: new Date(holdUntil),
      rows: [{ label: 'hold', until: holdUntil }],
      releases: [1],
    });

    expect(ended.logs).toHaveLength(row.logs);
  },
);

test('it finishes the lease cleanup when a forced sleep resumes under a claim', async () => {
  const killer = buildOperationKiller({
    moment: 'before-commit',
    stopAt: 1,
    step: { kind: 'vm.forced-sleep', name: 'commitMemory' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });

  const holdUntil = ctx.now() + 600_000;

  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  const head = await ctx.db.log.readHead();

  const sleeping = ctx.client.imps.sleep({ name: imp.id, force: true });

  await waitForInterruption(killer.stopped, sleeping);

  const cut = await ctx.readRelease(imp.id, head);

  expect(cut).toStrictEqual({
    rows: [
      { label: 'build', until: holdUntil + 300_000 },
      { label: 'hold', until: holdUntil },
    ],
    releases: [],
    logs: [],
  });

  await seedImpClaim(ctx, imp.id);

  await ctx.restartImpd();
  await ctx.restartImpd();

  const [impAfter] = await ctx.impd.tableCore.readViewImps([imp.id]);
  const [work] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');
  const ended = await ctx.readRelease(imp.id, head);

  expect({
    state: impAfter?.state,
    awakeUntilMs: impAfter?.awakeUntilMs,
    ownerMay: impAfter?.claim?.ownerMay,
    work: work?.state,
    rows: ended.rows,
    releases: ended.releases,
  }).toStrictEqual({
    state: 'sleeping',
    awakeUntilMs: holdUntil,
    ownerMay: 'keep',
    work: 'succeeded',
    rows: [{ label: 'hold', until: holdUntil }],
    releases: [1],
  });

  expect(ended.logs).toHaveLength(1);
});

test.each([
  {
    command: 'stop',
    kind: 'imp.stop',
    state: 'stopped',
    moment: 'the delete of a lease',
    failure: "BEFORE DELETE ON imp_leases WHEN old.label = 'build'",
  },
  {
    command: 'sleep',
    kind: 'vm.forced-sleep',
    state: 'sleeping',
    moment: 'the delete of a lease',
    failure: "BEFORE DELETE ON imp_leases WHEN old.label = 'build'",
  },
  {
    command: 'stop',
    kind: 'imp.stop',
    state: 'stopped',
    moment: 'the write after its leases are deleted',
    failure: 'BEFORE UPDATE ON imps WHEN new.hold_until <> old.hold_until',
  },
  {
    command: 'sleep',
    kind: 'vm.forced-sleep',
    state: 'sleeping',
    moment: 'the write after its leases are deleted',
    failure: 'BEFORE UPDATE ON imps WHEN new.hold_until <> old.hold_until',
  },
] as const)(
  'it retries a forced $command after $moment fails, and publishes the release once',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'willow' });

    await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });

    const holdUntil = ctx.now() + 600_000;

    await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

    const before = await ctx.readLeaseRows(imp.id);
    const head = await ctx.db.log.readHead();

    ctx.db.sqlite.run(
      `CREATE TRIGGER fail_lease_cleanup ${row.failure} BEGIN SELECT RAISE(ABORT, 'lease cleanup failed'); END`,
    );

    await expect(ctx.client.imps[row.command]({ name: imp.id, force: true })).rejects.toMatchObject(
      { code: 'PARKED' },
    );

    const parked = await ctx.readRelease(imp.id, head);
    const [current] = await ctx.impd.tableCore.readViewImps([imp.id]);

    expect({ state: current?.state, ...parked }).toStrictEqual({
      state: 'running',
      rows: before,
      releases: [],
      logs: [],
    });

    ctx.db.sqlite.run('DROP TRIGGER fail_lease_cleanup');

    await ctx.restartImpd();
    await ctx.restartImpd();

    const [work] = await readOperationsOfKind(ctx.db, row.kind);
    const ended = await ctx.readRelease(imp.id, head);
    const result = await ctx.client.imps.get({ name: imp.id });

    expect({
      work: work?.state,
      state: result.state,
      holdUntil: result.holdUntil,
      rows: ended.rows,
      releases: ended.releases,
    }).toStrictEqual({
      work: 'succeeded',
      state: row.state,
      holdUntil: new Date(holdUntil),
      rows: [{ label: 'hold', until: holdUntil }],
      releases: [1],
    });

    expect(ended.logs).toHaveLength(1);
  },
);

test('it refuses a renew with PARKED while a forced stop waits for its recovery', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });

  const before = await ctx.readLeaseRows(imp.id);

  ctx.db.sqlite.run(
    "CREATE TRIGGER fail_lease_cleanup BEFORE DELETE ON imp_leases BEGIN SELECT RAISE(ABORT, 'lease cleanup failed'); END",
  );

  await toSettledResult(ctx.client.imps.stop({ name: imp.id, force: true }));

  await expect(
    ctx.client.leases.renew({ name: imp.id, label: 'build', ttlSeconds: 1800 }),
  ).rejects.toMatchObject({ code: 'PARKED' });

  const after = await ctx.readLeaseRows(imp.id);

  expect(after).toStrictEqual(before);
});

test.each<{
  title: string;
  act: (ctx: Awaited<ReturnType<typeof setupTest>>) => Promise<unknown>;
  untilS: number;
}>([
  {
    title: 'an acquire',
    act: (ctx) => ctx.client.leases.acquire({ name: 'willow', label: 'new', ttlSeconds: 1200 }),
    untilS: 1200,
  },
  {
    title: 'a renew',
    act: (ctx) => ctx.client.leases.renew({ name: 'willow', label: 'build', ttlSeconds: 1800 }),
    untilS: 1800,
  },
  {
    title: 'a release',
    act: (ctx) => ctx.client.leases.release({ name: 'willow', label: 'build' }),
    untilS: 600,
  },
  { title: 'a list', act: (ctx) => ctx.client.leases.list({ name: 'willow' }), untilS: 900 },
  {
    title: 'a hold',
    act: (ctx) => ctx.client.imps.hold({ name: 'willow', seconds: 1200 }),
    untilS: 1200,
  },
  {
    title: 'a hold of 0 seconds',
    act: (ctx) => ctx.client.imps.hold({ name: 'willow', seconds: 0 }),
    untilS: 900,
  },
  {
    title: 'a forced sleep',
    act: (ctx) => ctx.client.imps.sleep({ name: 'willow', force: true }),
    untilS: 600,
  },
  {
    title: 'a forced stop',
    act: (ctx) => ctx.client.imps.stop({ name: 'willow', force: true }),
    untilS: 600,
  },
  { title: 'the sleep of a shutdown', act: (ctx) => ctx.imps.sleepAllImps(), untilS: 900 },
  {
    title: 'a restart by the watchdog',
    act: async (ctx) => {
      const imp = await ctx.client.imps.get({ name: 'willow' });

      await ctx.observeSilentAgent(imp.id);
    },
    untilS: 900,
  },
])('it keeps the time on the imp equal to the latest live row after $title', async (row) => {
  const ctx = await setupTest({
    env: { IMP_WATCHDOG_ACTION: 'restart', IMP_WATCHDOG_TIMEOUT_S: '10' },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  const startMs = ctx.now();

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });
  await row.act(ctx);

  const rows = await ctx.readLeaseRows(imp.id);
  const [current] = await ctx.impd.tableCore.readViewImps([imp.id]);

  expect({
    onImp: current?.awakeUntilMs,
    latestRow: Math.max(...rows.map((lease) => lease.until ?? Number.MAX_SAFE_INTEGER)),
  }).toStrictEqual({
    onImp: startMs + row.untilS * 1000,
    latestRow: startMs + row.untilS * 1000,
  });
});

test.each(['sleep', 'stop'] as const)(
  'it keeps the time on the imp equal to its hold after an asked %s',
  async (command) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'willow' });

    await ctx.client.imps.hold({ name: imp.id, seconds: 600 });
    await ctx.client.imps[command]({ name: imp.id });

    const rows = await ctx.readLeaseRows(imp.id);
    const [current] = await ctx.impd.tableCore.readViewImps([imp.id]);

    expect({ onImp: current?.awakeUntilMs, rows }).toStrictEqual({
      onImp: ctx.now() + 600_000,
      rows: [{ label: 'hold', until: ctx.now() + 600_000 }],
    });
  },
);

test('it leaves a time on the imp that is over, and equal to its row, after an idle sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  const endMs = ctx.now() + 60_000;

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 60 });

  ctx.advance(300_000);

  await ctx.impd.idle.runCheck();

  const rows = await ctx.readLeaseRows(imp.id);
  const [current] = await ctx.impd.tableCore.readViewImps([imp.id]);

  expect({ state: current?.state, onImp: current?.awakeUntilMs, rows }).toStrictEqual({
    state: 'sleeping',
    onImp: endMs,
    rows: [{ label: 'build', until: endMs }],
  });

  expect(endMs).toBeLessThan(ctx.now());
});

test.each(['restart', 'snapshot'] as const)(
  'it keeps the lease and hold through a watchdog %s',
  async (action) => {
    const ctx = await setupTest({
      env: { IMP_WATCHDOG_ACTION: action, IMP_WATCHDOG_TIMEOUT_S: '10' },
    });

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'willow' });

    await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
    await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

    const before = await ctx.readLeaseRows(imp.id);
    const running = await ctx.impd.tableCore.readViewImps([imp.id]);

    const vmID = running[0]?.vmID;

    invariant(typeof vmID === 'string');

    ctx.impd.imps.tracker.reserve(imp.id, 'exec', () => {}).bind(vmID);

    await ctx.observeSilentAgent(imp.id);

    const [work] = await readOperationsOfKind(ctx.db, 'imp.restart');
    const rows = await ctx.readLeaseRows(imp.id);
    const result = await ctx.client.imps.get({ name: imp.id });

    expect({
      work: work?.state,
      state: result.state,
      why: result.coldBootReason,
      uses: ctx.impd.imps.tracker.count(imp.id),
      rows,
    }).toStrictEqual({
      work: 'succeeded',
      state: 'running',
      why: 'the watchdog restarted it: its agent stopped answering',
      uses: 0,
      rows: before,
    });
  },
);

test.each([
  { budget: '8192', state: 'running', boots: 1 },
  { budget: '128', state: 'stopped', boots: 0 },
] as const)(
  'it keeps lease rows when stored restart resumes at a RAM budget of $budget MiB',
  async (row) => {
    const killer = buildOperationKiller({
      moment: 'after-commit',
      stopAt: 1,
      step: { kind: 'imp.restart', name: 'stop' },
    });

    const ctx = await setupTest({
      env: { IMP_WATCHDOG_ACTION: 'snapshot', IMP_WATCHDOG_TIMEOUT_S: '10' },
      wrapDatabase: killer.wrap,
    });

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'willow' });

    const lease = await ctx.client.leases.acquire({
      name: imp.id,
      label: 'build',
      ttlSeconds: 900,
    });

    await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

    invariant(lease.until);

    const before = await ctx.readLeaseRows(imp.id);

    const restarting = ctx.observeSilentAgent(imp.id);

    await waitForInterruption(killer.stopped, restarting);

    const cut = await ctx.readLeaseRows(imp.id);
    const [interrupted] = await readOperationsOfKind(ctx.db, 'imp.restart');

    expect(interrupted?.steps.find((step) => step.name === 'stop')?.state).toBe('succeeded');

    await ctx.restartImpd(undefined, {
      env: { IMP_RAM_BUDGET_MIB: row.budget, IMP_BOOT_RESERVE_PERCENT: '100' },
    });

    await waitFor(async () => {
      const [work] = await readOperationsOfKind(ctx.db, 'imp.restart');

      expect(work?.state).toBe('succeeded');
    });

    const result = await ctx.client.imps.get({ name: imp.id });
    const ended = await ctx.readLeaseRows(imp.id);

    expect({
      cut,
      ended,
      state: result.state,
      deadline: result.holdUntil,
      boots: ctx.fake.alive.size,
    }).toStrictEqual({
      cut: before,
      ended: before,
      state: row.state,
      deadline: lease.until,
      boots: row.boots,
    });
  },
);

test.each([
  { moment: 'before-commit', cutLabels: ['build'] },
  { moment: 'after-commit', cutLabels: [] },
] as const)(
  'it removes leases with the imp row when removal is interrupted $moment',
  async (row) => {
    const killer = buildOperationKiller({
      moment: row.moment,
      stopAt: 1,
      step: { kind: 'imp.remove', name: 'row' },
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'willow' });

    await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });

    const removing = ctx.client.imps.remove({ name: imp.id });

    await waitForInterruption(killer.stopped, removing);

    const cut = await ctx.readLeaseRows(imp.id);
    const [record] = await ctx.impd.tableCore.readViewImps([imp.id]);

    expect({ exists: record !== undefined, labels: cut.map((lease) => lease.label) }).toStrictEqual(
      {
        exists: row.moment === 'before-commit',
        labels: [...row.cutLabels],
      },
    );

    await ctx.restartImpd();

    await waitFor(async () => {
      const [work] = await readOperationsOfKind(ctx.db, 'imp.remove');

      expect(work?.state).toBe('succeeded');
    });

    const rows = await ctx.readLeaseRows(imp.id);

    expect(rows).toStrictEqual([]);
  },
);

test('it finishes a hold-triggered wake before a competing stop and keeps the hold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.imps.sleep({ name: imp.id });

  const loading = ctx.fake.holdCall('loadMemory', 'before');

  onTestFinished(loading.release);

  const holding = ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  await Promise.race([loading.reached, holding]);

  const stopping = ctx.client.imps.stop({ name: imp.id });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  loading.release();

  const held = await holding;
  const stopped = await stopping;
  const rows = await ctx.readLeaseRows(imp.id);

  expect({
    held: held.state,
    stopped: stopped.state,
    rows,
    running: ctx.fake.alive.size,
  }).toStrictEqual({
    held: 'running',
    stopped: 'stopped',
    rows: [{ label: 'hold', until: ctx.now() + 600_000 }],
    running: 0,
  });
});

test('it keeps the hold write and wake in one turn when restore is queued', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });
  const checkpoint = await ctx.client.checkpoints.create({ name: imp.id });

  await ctx.client.imps.sleep({ name: imp.id });

  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const loading = ctx.fake.holdCall('loadMemory', 'before');

  onTestFinished(() => {
    gate.resolve();
    loading.release();
  });

  // Queue both RPCs before hold starts so restore can take the turn if hold yields it.
  const holder = ctx.imps.withImpId(imp.id, () => {
    entered.resolve();

    return gate.promise;
  });

  await Promise.race([entered.promise, holder]);

  const holding = ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const restoring = ctx.client.checkpoints.restore({ name: imp.id, checkpoint: checkpoint.id });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(3);
  });

  gate.resolve();

  const first = await Promise.race([
    loading.reached.then(() => 'hold wake'),
    holding.then(() => 'hold finished'),
    restoring.then(() => 'restore finished'),
  ]);

  const rows = await ctx.readLeaseRows(imp.id);
  const restoreWork = await readOperationsOfKind(ctx.db, 'imp.restore');

  loading.release();

  const [held, restored] = await Promise.all([holding, restoring, holder]);

  const holdUntil = ctx.now() + 600_000;

  expect(first).toBe('hold wake');

  expect({
    rows,
    restoreWork,
    heldUntil: held.holdUntil,
    restoredUntil: restored.holdUntil,
  }).toStrictEqual({
    rows: [{ label: 'hold', until: holdUntil }],
    restoreWork: [],
    heldUntil: new Date(holdUntil),
    restoredUntil: new Date(holdUntil),
  });

  expect(restored.state).toBe('running');
});

test.each([
  { kind: 'the live disk', from: {}, env: {} },
  { kind: 'a checkpoint', from: { checkpoint: 'before-update' }, env: {} },
  { kind: 'memory', from: { memory: true }, env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
] as const)('it leaves the leases and hold on the source when forking $kind', async (row) => {
  const ctx = await setupTest({
    cgroups: buildStubCpuCgroups().cgroups,
    env: row.env,
  });

  ctx.fake.agent.version = '0.22.0';

  ctx.setClock(Date.UTC(2026, 9, 1, 12));

  await ctx.createTestImage('ubuntu');

  const source = await createReadyImp(ctx.client, { name: 'orchard' });

  await ctx.client.checkpoints.create({ name: source.id, label: 'before-update' });

  const leased = await ctx.client.leases.acquire({
    name: source.id,
    label: 'harvest',
    ttlSeconds: 900,
  });

  await ctx.client.imps.hold({ name: source.id, seconds: 600 });

  const fork = await ctx.client.imps.fork({ source: source.id, name: 'orchard-copy', ...row.from });
  const original = await ctx.client.imps.get({ name: source.id });

  expect({
    forkLeases: await ctx.client.leases.list({ name: fork.id }),
    forkHold: fork.holdUntil,
    sourceLeases: await ctx.client.leases.list({ name: source.id }),
    sourceHold: original.holdUntil,
  }).toStrictEqual({
    forkLeases: [],
    forkHold: undefined,
    sourceLeases: [
      leased,
      {
        ...leased,
        owner: { ...leased.owner, label: 'hold' },
        until: new Date(ctx.now() + 600_000),
      },
    ],
    sourceHold: new Date(ctx.now() + 900_000),
  });
});

test('it leaves active leases and holds on the original imp when restoring a backup', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'lease-restic-'));

  const nowMs = Date.UTC(2026, 9, 2);

  onTestFinished(() => rm(repoDir, { recursive: true, force: true }));

  const stub = buildStubRestic({ repoDir, now: () => new Date(nowMs) });

  const ctx = await setupTest({
    env: {
      IMP_BACKUP_REPOSITORY: repoDir,
      IMP_BACKUP_PASSWORD_FILE: join(repoDir, 'fixture-password'),
    },
    boundaries: { runCommand: createStubResticCommand(stub.restic) },
  });

  ctx.setClock(nowMs);

  await ctx.createTestImage('base');

  await writeFile(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const source = await ctx.imps.createImp({ name: 'orchard' });

  const leased = await ctx.client.leases.acquire({
    name: source.id,
    label: 'harvest',
    ttlSeconds: 900,
  });

  await ctx.client.imps.hold({ name: source.id, seconds: 600 });
  await ctx.client.backups.run();

  const restored = await ctx.client.backups.restore({ name: 'orchard', as: 'orchard-restored' });
  const copy = await ctx.client.imps.get({ name: 'orchard-restored' });
  const original = await ctx.client.imps.get({ name: source.id });

  expect({
    restoredNames: restored.imps.map((imp) => imp.name),
    copyLeases: await ctx.client.leases.list({ name: copy.id }),
    copyHold: copy.holdUntil,
    sourceLeases: await ctx.client.leases.list({ name: source.id }),
    sourceHold: original.holdUntil,
  }).toStrictEqual({
    restoredNames: ['orchard-restored'],
    copyLeases: [],
    copyHold: undefined,
    sourceLeases: [
      leased,
      {
        ...leased,
        owner: { ...leased.owner, label: 'hold' },
        until: new Date(ctx.now() + 600_000),
      },
    ],
    sourceHold: new Date(ctx.now() + 900_000),
  });
});

test.each([false, true])(
  'it keeps the lease of an imp when the target of its move has no room, with stop %p',
  async (stop) => {
    const ctx = await setupMoveHosts({
      target: {
        boundaries: {
          readDiskSpace: () => Promise.resolve({ usedBytes: 1024, availableBytes: 0 }),
        },
      },
    });

    await createUbuntuImage(ctx.source);

    const source = ctx.source.client;

    await createReadyImp(source, { name: 'willow', image: 'ubuntu' });

    await source.leases.acquire({ name: 'willow', label: 'build', ttlSeconds: 900 });

    const before = await readImpByName(ctx.source.db, 'willow');

    invariant(typeof before?.vmId === 'string');

    await expect(ctx.runMove('willow', stop)).rejects.toMatchObject({ code: 'DISK_FULL' });

    const imp = await readImpByName(ctx.source.db, 'willow');
    const leases = await source.leases.list({ name: 'willow' });

    expect({
      state: imp?.state,
      vmID: imp?.vmId,
      leases: leases.map((lease) => lease.owner.label),
      kept: await readMoveLeftovers(ctx.source),
    }).toStrictEqual({
      state: 'running',
      vmID: before.vmId,
      leases: ['build'],
      kept: NOTHING_LEFT,
    });
  },
);

test('it explains that a lease keeps an imp awake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'cedar', image: 'ubuntu' });

  await ctx.client.leases.acquire({ name: 'cedar', label: 'job', ttlSeconds: 600 });

  const [seen] = await ctx.impd.tableCore.readViewImps([imp.id]);

  invariant(seen && ctx.impd.idleSleep);

  await ctx.impd.idleSleep.follow(seen, {
    kind: 'answered',
    cpuMs: 0,
    atMs: ctx.now(),
    reading: { tcpConnections: 0 },
  });

  const explained = await ctx.client.imps.explain({ name: 'cedar' });

  expect(explained.awake).toStrictEqual({
    because: 'hold',
    message: 'A lease or a hold keeps it awake. It can sleep when the last one ends.',
  });
});

test('it leaves a leased imp running and free', async () => {
  const ctx = await setupMoveHosts();

  await createUbuntuImage(ctx.source);

  const source = ctx.source.client;

  await createReadyImp(source, { name: 'willow', image: 'ubuntu' });

  await source.leases.acquire({ name: 'willow', label: 'build', ttlSeconds: 900 });

  await expect(ctx.runMove('willow')).rejects.toMatchObject({ code: 'LEASED' });

  const refused = await source.imps.get({ name: 'willow' });
  const kept = await readMoveLeftovers(ctx.source);

  await source.leases.release({ name: 'willow', label: 'build' });
  await source.imps.stop({ name: 'willow' });

  const stopped = await source.imps.get({ name: 'willow' });

  expect({ refused: refused.state, kept, stopped: stopped.state }).toStrictEqual({
    refused: 'running',
    kept: NOTHING_LEFT,
    stopped: 'stopped',
  });
});

test('it moves a leased imp with --stop, and leaves the lease behind', async () => {
  const ctx = await setupMoveHosts();

  await createUbuntuImage(ctx.source);

  const source = ctx.source.client;

  const imp = await createReadyImp(source, { name: 'willow', image: 'ubuntu' });

  await source.leases.acquire({ name: 'willow', label: 'build', ttlSeconds: 900 });
  await ctx.runMove('willow', true);

  const arrived = await ctx.target.client.imps.get({ name: 'willow' });

  expect({ id: arrived.id, state: arrived.state, leases: arrived.leases }).toStrictEqual({
    id: imp.id,
    state: 'stopped',
    leases: { leases: [], otherCount: 0 },
  });
});

test('it leaves live leases and holds behind when an already sleeping imp moves', async () => {
  const ctx = await setupMoveHosts({ isShared: true });

  await createUbuntuImage(ctx.source);

  const source = ctx.source.client;

  const imp = await createReadyImp(source, { name: 'willow', image: 'ubuntu' });

  await source.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await source.imps.hold({ name: imp.id, seconds: 600 });
  await ctx.source.imps.sleepAllImps();

  const sleeping = await source.imps.get({ name: imp.id });

  invariant(sleeping.state === 'sleeping');

  const sent = await ctx.runMove('willow');

  const target = ctx.target.client;

  const status = await source.moves.status({ ticket: sent.ticket });
  const received = await target.imps.get({ name: imp.id });
  const leases = await target.leases.list({ name: imp.id });

  const rows = await ctx.target.db
    .selectFrom('imp_leases')
    .select('label')
    .where('imp_id', '=', imp.id)
    .execute();

  expect({
    left: status.left,
    id: received.id,
    view: received.leases,
    holdUntil: received.holdUntil,
    leases,
    rows,
  }).toStrictEqual({
    left: [{ what: '2 lease(s)', why: expect.any(String) }],
    id: imp.id,
    view: { leases: [], otherCount: 0 },
    holdUntil: undefined,
    leases: [],
    rows: [],
  });
});

test('it keeps lease rows when a watchdog restart cannot stop the VM', async () => {
  const ctx = await setupTest({
    env: { IMP_WATCHDOG_ACTION: 'restart', IMP_WATCHDOG_TIMEOUT_S: '10' },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  const before = await ctx.readLeaseRows(imp.id);

  ctx.fake.queue('stop', 'fail');

  await ctx.observeSilentAgent(imp.id);

  const [work] = await readOperationsOfKind(ctx.db, 'imp.restart');
  const rows = await ctx.readLeaseRows(imp.id);
  const result = await ctx.client.imps.get({ name: imp.id });

  expect({
    work: work?.state,
    state: result.state,
    rows,
    survivors: ctx.fake.alive.size,
  }).toStrictEqual({
    work: 'failed',
    state: 'error',
    rows: before,
    survivors: 1,
  });
});

test.each([
  { kind: 'imp.restart', name: 'stop', state: 'running', expected: 'stopped' },
  { kind: 'vm.restore-boot', name: 'launch', state: 'succeeded', expected: 'error' },
  { kind: 'imp.restart', name: 'boot', state: 'succeeded', expected: 'error' },
] as const)('it keeps lease rows when a kernel fault interrupts $kind at $name', async (row) => {
  const killer = buildOperationKiller({ moment: 'after-commit', stopAt: 1, step: row });
  const fault = buildHostFault();

  const ctx = await setupTest({
    env: { IMP_WATCHDOG_ACTION: 'snapshot', IMP_WATCHDOG_TIMEOUT_S: '10' },
    boundaries: { imps: { kernelOops: fault.watch } },
    wrapDatabase: killer.wrap,
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  const before = await ctx.readLeaseRows(imp.id);

  const restarting = ctx.observeSilentAgent(imp.id);

  await waitForInterruption(killer.stopped, restarting);

  const [cut] = await ctx.impd.tableCore.readViewImps([imp.id]);
  const [interrupted] = await readOperationsOfKind(ctx.db, row.kind);

  expect(interrupted?.steps.find((step) => step.name === row.name)?.state).toBe(row.state);

  const params = interrupted?.params;
  const vmID = row.kind === 'vm.restore-boot' && isRecord(params) ? params['vmId'] : cut?.vmID;

  invariant(typeof vmID === 'string');

  fault.owners.add(vmID);
  ctx.fake.alive.clear();

  await ctx.restartImpd();

  await waitFor(async () => {
    const [work] = await readOperationsOfKind(ctx.db, 'imp.restart');

    expect(work?.state).toBe('succeeded');
  });

  const result = await ctx.readFault(imp.id);

  expect(result).toStrictEqual({
    state: row.expected,
    fault: true,
    boot: fault.bootID,
    rows: before,
  });
});

test('it keeps lease rows when a kernel fault follows a completed watchdog restart', async () => {
  const fault = buildHostFault();

  const ctx = await setupTest({
    env: { IMP_WATCHDOG_ACTION: 'snapshot', IMP_WATCHDOG_TIMEOUT_S: '10' },
    boundaries: { imps: { kernelOops: fault.watch } },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  const before = await ctx.readLeaseRows(imp.id);

  await ctx.observeSilentAgent(imp.id);

  const [work] = await readOperationsOfKind(ctx.db, 'imp.restart');
  const [cut] = await ctx.impd.tableCore.readViewImps([imp.id]);

  invariant(
    work?.state === 'succeeded' && typeof cut?.vmID === 'string' && cut.vmID.length > 0,
    'The watchdog restart must finish first.',
  );

  fault.owners.add(cut.vmID);
  ctx.fake.alive.clear();

  await ctx.restartImpd();

  const after = await readOperationsOfKind(ctx.db, 'imp.restart');
  const result = await ctx.readFault(imp.id);

  expect(after.map((entry) => [entry.id, entry.state])).toStrictEqual([[work.id, 'succeeded']]);
  expect(result).toStrictEqual({ state: 'stopped', fault: true, boot: fault.bootID, rows: before });
});

test('it keeps lease rows when a kernel fault interrupts the watchdog memory write', async () => {
  const fault = buildHostFault();

  const ctx = await setupTest({
    env: { IMP_WATCHDOG_ACTION: 'snapshot', IMP_WATCHDOG_TIMEOUT_S: '10' },
    boundaries: { imps: { kernelOops: fault.watch } },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'willow' });

  await ctx.client.leases.acquire({ name: imp.id, label: 'build', ttlSeconds: 900 });
  await ctx.client.imps.hold({ name: imp.id, seconds: 600 });

  const before = await ctx.readLeaseRows(imp.id);

  const writing = ctx.fake.holdCall('writeMemory', 'before');

  // If a check failed before restart, park the old caller before it can recreate the run directory.
  ctx.stack.defer(() => {
    ctx.fake.startGeneration();
    writing.release();
  });

  await waitForInterruption(writing.reached, ctx.observeSilentAgent(imp.id));

  const [capture] = await readOperationsOfKind(ctx.db, 'files.capture');
  const restarts = await readOperationsOfKind(ctx.db, 'imp.restart');
  const [cut] = await ctx.impd.tableCore.readViewImps([imp.id]);

  invariant(
    capture &&
      capture.steps.some((step) => step.name === 'stage' && step.state === 'running') &&
      restarts.length === 0 &&
      typeof cut?.vmID === 'string' &&
      cut.vmID.length > 0,
    'The watchdog must still be capturing memory before the restart.',
  );

  fault.owners.add(cut.vmID);
  ctx.fake.alive.clear();

  const restarting = ctx.restartImpd();

  writing.release();

  await restarting;

  const after = await readOperationsOfKind(ctx.db, 'files.capture');
  const result = await ctx.readFault(imp.id);

  expect(after.map((entry) => [entry.id, entry.state])).toStrictEqual([[capture.id, 'failed']]);
  expect(result).toStrictEqual({ state: 'stopped', fault: true, boot: fault.bootID, rows: before });
});
