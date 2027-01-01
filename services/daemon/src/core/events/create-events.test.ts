import { expect, mock, onTestFinished, test } from 'bun:test';
import { appendEvent, pruneEvents } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { removeImp } from '../../test-utils/platform/remove-imp';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { writeUnknownBoot } from '../state/list-cold-boots';
import { openTableCore } from '../tables/open-table-core';
import { isRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import type { EventPosition } from './events';

async function setupTest() {
  const database = await createTestDatabase();

  const core = await openTableCore(database.db, {
    columns: {},
    existing: [],
    reservedLabels: ['held', 'bay-admin'],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  return { ...database, core };
}

test('it stamps events with the same transaction time and the imp at each write', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'original' }));

  const id = toTagged<ImpID>(imp.id);

  const head = await ctx.core.events.read(null, 0);

  invariant(!isRefused(head));

  const timestamps: number[] = [];

  const end = ctx.core.events.follow(() => {
    timestamps.push(1);
  });

  const when = await ctx.core.transact(async (trx, atMs) => {
    await ctx.core.events.append(trx, { kind: 'sample', body: { count: 4 }, impID: id });
    await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'renamed' });

    expect(timestamps).toStrictEqual([]);

    return atMs;
  });

  end();
  invariant(!isRefused(when));

  const page = await ctx.core.events.read(head.next, 10);

  invariant(!isRefused(page));

  expect(
    page.events.map((event) => ({
      at: event.atMs,
      kind: event.kind,
      body: event.body,
      imp: event.imp?.name,
      was: event.was?.name,
    })),
  ).toStrictEqual([
    { at: when, kind: 'sample', body: { count: 4 }, imp: 'original', was: undefined },
    { at: when, kind: 'updated', body: {}, imp: 'renamed', was: 'original' },
  ]);

  expect(timestamps).toStrictEqual([1]);
});

test('it advances past entries that are none of the core’s, so a reader can reach its own events', async () => {
  const ctx = await setupTest();
  const start = await ctx.core.events.read(null, 0);

  invariant(!isRefused(start));

  await ctx.db.log.write({ ev: 'MoveStarted', impId: 'imp-1', name: 'cedar' }, 1);

  await ctx.core.transact((trx) =>
    ctx.core.events.append(trx, { kind: 'note', body: 'ready', impID: null }),
  );

  const page = await ctx.core.events.read(start.next, 1);

  invariant(!isRefused(page));

  expect(page.events.map((item) => item.kind)).toStrictEqual(['note']);
});

test('it refuses a position from another log', async () => {
  const ctx = await setupTest();

  const other = toTagged<EventPosition>('another/0');

  const result = await ctx.core.events.read(other, 8);

  expect(result).toMatchObject({ kind: 'refused', code: 'POSITION_LOST' });
});

test('it refuses a reader behind the prune point', async () => {
  const ctx = await setupTest();
  const start = await ctx.core.events.read(null, 0);

  invariant(!isRefused(start));

  await ctx.core.transact((trx) =>
    ctx.core.events.append(trx, { kind: 'note', body: null, impID: null }),
  );

  await ctx.db.transaction().execute((trx) => pruneEvents(trx, Number.MAX_SAFE_INTEGER));

  const result = await ctx.core.events.read(start.next, 8);

  expect(result).toMatchObject({ code: 'POSITION_LOST' });
});

test('it reports an unreadable event and reaches the next entry without waiting', async () => {
  const ctx = await setupTest();
  const head = await ctx.core.events.read(null, 0);

  invariant(!isRefused(head));

  await appendEvent(ctx.db, {
    kind: 'core.event',
    targetId: 'bay',
    operationId: null,
    payload: { invalid: true },
    at: 1,
  });

  await ctx.core.transact((trx) =>
    ctx.core.events.append(trx, { kind: 'valid', body: null, impID: null }),
  );

  const page = await ctx.core.events.read(head.next, 2);

  invariant(!isRefused(page));

  expect(page.events.map((item) => ({ kind: item.kind, body: item.body }))).toStrictEqual([
    { kind: 'Unreadable', body: { impID: 'bay' } },
    { kind: 'valid', body: null },
  ]);
});

test('it resumes at the next page after one unreadable event', async () => {
  const ctx = await setupTest();
  const start = await ctx.core.events.read(null, 0);

  invariant(!isRefused(start));

  await appendEvent(ctx.db, {
    kind: 'core.event',
    targetId: 'bay',
    operationId: null,
    payload: { invalid: true },
    at: 1,
  });

  await ctx.core.transact((trx) =>
    ctx.core.events.append(trx, { kind: 'next', body: { delivered: true }, impID: null }),
  );

  const first = await ctx.core.events.read(start.next, 1);

  invariant(!isRefused(first));

  const second = await ctx.core.events.read(first.next, 1);

  invariant(!isRefused(second));

  expect(
    [first.events, second.events].map((page) =>
      page.map((entry) => ({ kind: entry.kind, body: entry.body })),
    ),
  ).toStrictEqual([
    [{ kind: 'Unreadable', body: { impID: 'bay' } }],
    [{ kind: 'next', body: { delivered: true } }],
  ]);
});

test('it serves the API and the core from one row of the log', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  const previous = await ctx.db.log.readHead();
  const start = await ctx.core.events.read(null, 0);

  invariant(!isRefused(start));

  await ctx.core.transact((trx) => ctx.core.appendChange(trx, id, 'released', { released: 2 }));

  const head = await ctx.db.log.readHead();
  const api = await ctx.db.log.readAfter(previous, 10);
  const core = await ctx.core.events.read(start.next, 10);

  invariant(api.kind === 'events' && !isRefused(core));

  expect({ rows: head - previous, api: api.events, core: core.events }).toStrictEqual({
    rows: 1,
    api: [
      expect.objectContaining({ ev: 'ImpChanged', reason: 'released', detail: { released: 2 } }),
    ],
    core: [expect.objectContaining({ kind: 'released', body: { released: 2 } })],
  });
});

test("it logs an imp's life in the core's own words, each fact once", async () => {
  const ctx = await setupTest();
  const start = await ctx.core.events.read(null, 0);

  invariant(!isRefused(start));

  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'cedar' }));

  const id = toTagged<ImpID>(imp.id);

  await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

  await ctx.core.transact((trx) => ctx.core.appendChange(trx, id, 'held'));

  await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'rowan' }),
  );

  await writeUnknownBoot(ctx.db, imp.id, 'boot-1', new Date(1_800_000_000_000));
  await removeImp(ctx.db, imp.id);

  const page = await ctx.core.events.read(start.next, 10);

  invariant(!isRefused(page));

  expect(
    page.events.map((event) => ({
      kind: event.kind,
      body: event.body,
      imp: event.imp?.name,
      was: event.was && [event.was.name, event.was.coldBoots.length],
    })),
  ).toStrictEqual([
    { kind: 'created', body: {}, imp: 'cedar', was: null },
    { kind: 'stopped', body: {}, imp: 'cedar', was: null },
    { kind: 'held', body: {}, imp: 'cedar', was: null },
    { kind: 'updated', body: {}, imp: 'rowan', was: ['cedar', 0] },
    { kind: 'removed', body: {}, imp: undefined, was: ['rowan', 1] },
  ]);
});

test('it logs a decision about host memory, and tells a follower once', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ name: 'cedar' }));
  const start = await ctx.core.events.read(null, 0);

  invariant(!isRefused(start));

  const calls: string[] = [];

  const end = ctx.core.events.follow(() => {
    calls.push('event');
  });

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      decision: 'refused',
      impId: imp.id,
      name: 'cedar',
      trigger: 'admission',
      usedMib: 512,
      budgetMib: 4096,
    },
    1_800_000_000_000,
  );

  end();

  const page = await ctx.core.events.read(start.next, 10);

  invariant(!isRefused(page));

  expect({
    calls,
    events: page.events.map((event) => ({
      kind: event.kind,
      atMs: event.atMs,
      imp: event.imp?.name,
      body: event.body,
    })),
  }).toStrictEqual({
    calls: ['event'],
    events: [
      {
        kind: 'GovernorDecision',
        atMs: 1_800_000_000_000,
        imp: 'cedar',
        body: {
          decision: 'refused',
          name: 'cedar',
          trigger: 'admission',
          usedMib: 512,
          budgetMib: 4096,
        },
      },
    ],
  });
});

test('it rolls the event back when the change fails', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());
  const previous = await ctx.db.log.readHead();

  await expect(
    ctx.core.transact(async (trx) => {
      await ctx.core.appendChange(trx, toTagged<ImpID>(imp.id), 'held');

      throw new Error('cancelled');
    }),
  ).rejects.toThrow('cancelled');

  const after = await ctx.db.log.readHead();

  expect(after).toBe(previous);
});

test('it rolls the first event back even when the caller catches the failure of a second one', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const id = toTagged<ImpID>(imp.id);

  const previous = await ctx.db.log.readHead();

  ctx.db.sqlite.run(
    "CREATE TRIGGER break_event BEFORE INSERT ON events WHEN json_extract(new.payload, '$.reason')='released' BEGIN SELECT RAISE(ABORT,'event failed'); END",
  );

  await expect(
    ctx.core.transact(async (trx) => {
      await ctx.core.appendChange(trx, id, 'held');

      await expect(ctx.core.appendChange(trx, id, 'released')).rejects.toThrow('event failed');

      return null;
    }),
  ).rejects.toThrow('event failed');

  const after = await ctx.db.log.readHead();

  expect(after).toBe(previous);
});

test('it tells a follower nothing when the row of an event fails and the rest of the write commits', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  ctx.db.sqlite.run(
    "CREATE TRIGGER break_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'event failed'); END",
  );

  const follower = mock<() => void>();
  const stop = ctx.core.events.follow(follower);

  onTestFinished(() => {
    stop();
  });

  await withImpTransaction(ctx.db, async (trx, atMs) => {
    await expect(appendImpChange(trx, atMs, imp, { reason: 'held' })).rejects.toThrow(
      'event failed',
    );
  });

  expect(follower).not.toHaveBeenCalled();
});

test('it preserves historical events with no hold bit and distinguishes a current free disk', async () => {
  const ctx = await setupTest();
  const row = await createImp(ctx.db, buildMockNewImp());
  const [imp] = await ctx.core.readViewImps([row.id]);

  invariant(imp);

  const head = await ctx.core.events.read(null, 0);

  invariant(!isRefused(head));

  const { hasHostFaultHold, ...legacy } = imp;

  expect(hasHostFaultHold).toBe(false);

  await appendEvent(ctx.db, {
    kind: 'core.event',
    targetId: row.id,
    operationId: null,
    at: 1,
    payload: z.json().parse({
      kind: 'old',
      body: { count: 7 },
      imp: legacy,
      was: { ...legacy, hostFaultBootID: 'boot-1' },
    }),
  });

  await ctx.core.transact((trx) =>
    ctx.core.events.append(trx, { kind: 'new', body: { count: 8 }, impID: imp.id }),
  );

  const page = await ctx.core.events.read(head.next, 2);

  invariant(!isRefused(page));

  expect(
    page.events.map((event) => ({
      kind: event.kind,
      body: event.body,
      imp: event.imp,
      was: event.was,
    })),
  ).toStrictEqual([
    {
      kind: 'old',
      body: { count: 7 },
      imp: { ...imp, hasHostFaultHold: null },
      was: { ...imp, hostFaultBootID: 'boot-1', hasHostFaultHold: true },
    },
    { kind: 'new', body: { count: 8 }, imp, was: null },
  ]);
});
