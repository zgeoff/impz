import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { isBlockingLease } from './create-lease-store';
import { buildMockLeaseRecord } from './test-utils/build-mock-lease-record';
import { createLeaseReadGate } from './test-utils/create-lease-read-gate';
import { seedStoredLeases } from './test-utils/seed-leases';

async function setupTest(probe?: ReturnType<typeof createLeaseReadGate>['plugin']) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const reads = createLeaseReadGate();

  const harness = await startTestImpd(stack, {
    frozenClockMs: 1_800_000_000_000,
    wrapDatabase: (db) => {
      const gated = db.withPlugin(reads.plugin);
      const watched = probe === undefined ? gated : gated.withPlugin(probe);

      return Object.assign(watched, { log: db.log });
    },
  });

  const readRows = () =>
    harness.db.selectFrom('imp_leases').selectAll().orderBy('principal').orderBy('label').execute();

  const readEvents = async (after: number) => {
    const page = await harness.db.log.readAfter(after, 100);

    invariant(page.kind === 'events');

    return page.events;
  };

  return Object.assign(harness, { stack, gate: reads.gate, readRows, readEvents });
}

test.each([
  ['token:a', 'job', 'blocking', true],
  ['token:a', 'hold', 'not blocking', false],
  ['legacy', 'job', 'not blocking', false],
  ['legacy', 'hold', 'not blocking', false],
])('#isBlockingLease reports a %s lease labelled %s as %s', (holder, label, _verdict, expected) => {
  expect(isBlockingLease({ holder, label })).toBe(expected);
});

test('it sets the hold to the end of the lease', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const imp = await ctx.client.imps.get({ name: 'bay' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 60_000));
});

test('it sets the hold to the latest end of the live leases', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'long', ttlSeconds: 120 });
  await ctx.client.leases.acquire({ name: 'bay', label: 'short', ttlSeconds: 60 });

  const imp = await ctx.client.imps.get({ name: createdImp.id });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 120_000));
});

test('it stores a hold past the last date with no end and gives older readers a valid date', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 120 });

  const held = await ctx.client.imps.hold({ name: 'bay', seconds: Number.MAX_SAFE_INTEGER });
  const rows = await ctx.readRows();

  expect({
    deadline: held.holdUntil,
    stored: rows.find((row) => row.label === 'hold')?.until,
  }).toStrictEqual({ deadline: new Date(8_640_000_000_000_000), stored: null });
});

test('it moves the end and updates the display without changing when the lease was made', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  const created = ctx.now();

  const lease = await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  await ctx.client.leases.release({ name: 'bay', label: 'job' });

  await seedStoredLeases(ctx, [
    buildMockLeaseRecord({
      imp_id: createdImp.id,
      principal: lease.owner.principal,
      label: 'job',
      display: 'before',
      until: created + 60_000,
      created_at: created,
    }),
  ]);

  ctx.advance(30_000);

  await ctx.client.leases.renew({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const observed = await ctx.readRows();

  expect(observed).toStrictEqual([
    {
      imp_id: createdImp.id,
      principal: lease.owner.principal,
      label: 'job',
      display: lease.owner.display,
      until: created + 90_000,
      created_at: created,
    },
  ]);
});

test('it emits nothing for a renewal', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const head = await ctx.db.log.readHead();

  await ctx.client.leases.renew({ name: 'bay', label: 'job', ttlSeconds: 120 });

  const observed = await ctx.readEvents(head);

  expect(observed).toStrictEqual([]);
});

test('it emits one held event when an acquire changes the deadline', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });
  const head = await ctx.db.log.readHead();

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const last = await ctx.db.log.readHead();
  const observed = await ctx.readEvents(head);
  const snapshot = await ctx.imps.readImpRecordByRef({ kind: 'id', id: createdImp.id });

  invariant(snapshot);

  expect(observed).toStrictEqual([
    {
      ev: 'ImpChanged',
      reason: 'held',
      seq: last,
      imp: snapshot,
      at: new Date(ctx.now()),
    },
  ]);
});

test('it writes an ended lease anew and prunes other expired rows', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });
  await ctx.client.leases.acquire({ name: 'bay', label: 'other', ttlSeconds: 30 });

  ctx.advance(61_000);

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const rows = await ctx.readRows();

  expect(rows.map((row) => row.created_at)).toStrictEqual([ctx.now()]);
});

test.each([
  { advanceMs: 59_999, count: 1 },
  { advanceMs: 60_000, count: 0 },
  { advanceMs: 60_001, count: 0 },
])('it lists $count leases after $advanceMs ms', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  ctx.advance(row.advanceMs);

  const observed = await ctx.client.leases.list({ name: createdImp.id });

  expect(observed).toHaveLength(row.count);
});

test('it only lists the leases of the requested imp ID', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  await createReadyImp(ctx.client, { name: 'oak' });

  const requested = await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  await ctx.client.leases.acquire({ name: 'oak', label: 'job', ttlSeconds: 60 });

  const observed = await ctx.client.leases.list({ name: createdImp.id });

  expect(observed).toStrictEqual([requested]);
});

test('it lists no rows for an empty set of imps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const reader = ctx.impd.parts.find((part) => part.name === 'leases')?.impFields?.readEvent;

  invariant(reader);

  const before = ctx.gate.reads;

  const observed = await reader([]);

  expect({ observed, reads: ctx.gate.reads - before }).toStrictEqual({
    observed: new Map(),
    reads: 0,
  });
});

test('it sets the deadline back to the latest remaining end', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 120 });
  await ctx.client.leases.acquire({ name: 'bay', label: 'other', ttlSeconds: 300 });
  await ctx.client.leases.release({ name: 'bay', label: 'other' });

  const imp = await ctx.client.imps.get({ name: 'bay' });

  expect(imp.holdUntil).toStrictEqual(new Date(ctx.now() + 120_000));
});

test('it restores another holder’s finite deadline after releasing an unbounded hold', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  const other = ctx.buildClient(token.secret);

  await other.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 120 });

  const held = await ctx.client.imps.hold({ name: 'bay', seconds: Number.MAX_SAFE_INTEGER });

  await ctx.client.leases.release({ name: 'bay', label: 'hold' });

  const remaining = await ctx.client.imps.get({ name: 'bay' });

  expect({ before: held.holdUntil, after: remaining.holdUntil }).toStrictEqual({
    before: new Date(8_640_000_000_000_000),
    after: new Date(ctx.now() + 120_000),
  });
});

test('it removes only the caller’s own lease and leaves the stored service principals', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  const input = { imp_id: createdImp.id, label: 'job' };

  await seedStoredLeases(
    ctx,
    ['batch', 'service:batch', 'service:other'].map((principal) =>
      buildMockLeaseRecord({ ...input, principal }),
    ),
  );

  const made = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const token = ctx.buildClient(made.secret);

  await token.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  const result = await token.leases.release({ name: 'bay', label: 'job' });
  const rows = await ctx.readRows();

  expect({ result, remaining: rows.map((row) => row.principal) }).toStrictEqual({
    result: { released: true },
    remaining: ['batch', 'service:batch', 'service:other'],
  });
});

test('it reports a missing lease and emits nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  const head = await ctx.db.log.readHead();
  const result = await ctx.client.leases.release({ name: 'bay', label: 'job' });

  expect({ result, events: await ctx.readEvents(head) }).toStrictEqual({
    result: { released: false },
    events: [],
  });
});

test('it emits held for an empty hold release', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });
  const head = await ctx.db.log.readHead();

  await ctx.client.imps.hold({ name: 'bay', seconds: 0 });

  const last = await ctx.db.log.readHead();
  const observed = await ctx.readEvents(head);
  const snapshot = await ctx.imps.readImpRecordByRef({ kind: 'id', id: createdImp.id });

  invariant(snapshot);

  expect(observed).toStrictEqual([
    { ev: 'ImpChanged', reason: 'held', seq: last, imp: snapshot, at: new Date(ctx.now()) },
  ]);
});

test('it keeps both kinds of hold and counts only the blockers a forced stop removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  const input = { imp_id: createdImp.id, principal: 'token:a' };

  await seedStoredLeases(ctx, [
    buildMockLeaseRecord({ ...input, label: 'job' }),
    buildMockLeaseRecord({ ...input, label: 'other' }),
    buildMockLeaseRecord({ ...input, label: 'hold' }),
    buildMockLeaseRecord({ ...input, principal: 'legacy', label: 'hold' }),
  ]);

  const head = await ctx.db.log.readHead();

  await ctx.client.imps.stop({ name: 'bay', force: true });

  const rows = await ctx.readRows();

  expect(rows.map((row) => [row.principal, row.label])).toStrictEqual([
    ['legacy', 'hold'],
    ['token:a', 'hold'],
  ]);

  const events = await ctx.readEvents(head);

  const released = events.filter(
    (event) => event.ev === 'ImpChanged' && event.reason === 'released',
  );

  const snapshot = await ctx.imps.readImpRecordByRef({ kind: 'id', id: createdImp.id });

  invariant(snapshot);

  expect(released).toStrictEqual([
    {
      ev: 'ImpChanged',
      reason: 'released',
      detail: { released: 2 },
      seq: expect.any(Number),
      imp: snapshot,
      at: new Date(ctx.now()),
    },
  ]);
});

test('it skips a blocker that expires while the forced clear waits for SQLite', async () => {
  const requested = Promise.withResolvers<number>();
  const completed = Promise.withResolvers<number>();
  let watchLookup = false;

  const lookupQueries = new Set<unknown>();

  const ctx = await setupTest({
    transformQuery: (args) => {
      if (
        watchLookup &&
        lookupQueries.size === 0 &&
        args.node.kind === 'SelectQueryNode' &&
        JSON.stringify(args.node).includes('"artifact_tags"')
      ) {
        lookupQueries.add(args.queryId);
        requested.resolve(ctx.now());
      }

      return args.node;
    },
    transformResult: (args) => {
      if (lookupQueries.has(args.queryId)) {
        completed.resolve(ctx.now());
      }

      return Promise.resolve(args.result);
    },
  });

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 10 });

  const head = await ctx.db.log.readHead();

  const stoppingVM = ctx.fake.holdCall('stopVm', 'after');
  const acquired = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();

  ctx.stack.defer(() => {
    stoppingVM.release();
    unlock.resolve();
  });

  const stopping = ctx.client.imps.stop({ name: 'bay', force: true });

  await Promise.race([stoppingVM.reached, stopping]);

  const writer = ctx.db.transaction().execute(() => {
    acquired.resolve();

    return unlock.promise;
  });

  await acquired.promise;

  const beforeExpiryMs = ctx.now();

  watchLookup = true;

  stoppingVM.release();

  const requestedAtMs = await Promise.race([requested.promise, stopping]);

  ctx.advance(10_000);
  unlock.resolve();

  await writer;
  await stopping;

  const imp = await ctx.db
    .selectFrom('imps')
    .select('hold_until')
    .where('id', '=', createdImp.id)
    .executeTakeFirstOrThrow();

  const events = await ctx.readEvents(head);

  expect({
    requestedAtMs,
    completedAtMs: await completed.promise,
    rows: await ctx.readRows(),
    hold: imp.hold_until,
    changes: events.flatMap((event) => (event.ev === 'ImpChanged' ? [event.reason] : [])),
  }).toStrictEqual({
    requestedAtMs: beforeExpiryMs,
    completedAtMs: beforeExpiryMs + 10_000,
    rows: [],
    hold: null,
    changes: ['stopped'],
  });
});

test('it removes the rows with the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });
  await ctx.client.imps.remove({ name: 'bay' });

  const observed = await ctx.readRows();

  expect(observed).toStrictEqual([]);
});

test('it refuses a second writer for the feature table', async () => {
  const ctx = await setupTest();

  const spec = { feature: 'another', own: {}, perImp: { imp_leases: 'stays' } };

  expect(() => {
    Reflect.apply(ctx.impd.tableCore.openTables, null, [spec]);
  }).toThrow('Table already owned: imp_leases');
});

test('it checks the columns the lease owner declared on restart', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('ALTER TABLE imp_leases RENAME COLUMN principal TO unrelated');

  await expect(ctx.restartImpd()).rejects.toThrow('Invalid columns: imp_leases');
});

test('it gives only counts in the refusal and tailors the original blockers after a release and another acquire', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const createdImp = await createReadyImp(ctx.client, { name: 'bay' });
  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const client = ctx.buildClient(token.secret);
  const principal = ctx.impd.tokens.authenticate(token.secret);

  invariant(principal);

  const mine = await client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });

  await ctx.client.leases.acquire({ name: 'bay', label: 'other', ttlSeconds: 60 });
  await ctx.client.imps.hold({ name: 'bay', seconds: 600 });

  const part = ctx.impd.parts.find((item) => item.name === 'leases');
  const tailor = part?.refusals?.['LEASED'];

  invariant(part?.hooks?.beforeStop && tailor);

  const ended = new AbortController().signal;

  const refusal = await part.hooks.beforeStop(createdImp, { to: 'sleeping', how: 'asked' }, ended);

  invariant(refusal && typeof refusal !== 'function' && !(refusal instanceof Error));

  await client.leases.release({ name: 'bay', label: 'job' });
  await client.leases.acquire({ name: 'bay', label: 'later', ttlSeconds: 60 });

  const shown = await tailor(refusal, {
    principal,
    ended,
    access: {
      isHostReader: () => false,
      isHostManager: () => false,
      decideImp: () => null,
      canSee: () => true,
    },
  });

  expect({ private: refusal.data, shown: shown.data }).toStrictEqual({
    private: { leases: [], otherCount: 2 },
    shown: { leases: [mine], otherCount: 1 },
  });
});

test('it rolls the lease deletion and deadline back if the forced stop event fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'bay' });

  const lease = await ctx.client.leases.acquire({ name: 'bay', label: 'job', ttlSeconds: 60 });
  const head = await ctx.db.log.readHead();

  ctx.db.sqlite.run(`
    CREATE TRIGGER break_release BEFORE INSERT ON events
    WHEN new.kind = 'core.event' AND json_extract(new.payload, '$.kind') = 'released'
    BEGIN
      SELECT CASE
        WHEN EXISTS (SELECT 1 FROM imp_leases WHERE label = 'job')
          OR NOT EXISTS (
            SELECT 1 FROM imps WHERE name = 'bay' AND state = 'stopped' AND hold_until IS NULL
          )
        THEN RAISE(ABORT, 'the stop and lease cleanup were not written before the release event')
        ELSE RAISE(ABORT, 'event failed')
      END;
    END
  `);

  await expect(ctx.client.imps.stop({ name: 'bay', force: true })).rejects.toMatchObject({
    code: 'PARKED',
    data: { why: expect.stringContaining('event failed') },
  });

  const listed = await ctx.client.leases.list({ name: 'bay' });
  const held = await ctx.client.imps.get({ name: 'bay' });
  const events = await ctx.readEvents(head);

  invariant(lease.until);

  expect({ listed, deadline: held.holdUntil, state: held.state, events }).toStrictEqual({
    listed: [lease],
    deadline: lease.until,
    state: 'running',
    events: [],
  });
});
