import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImpEvent } from '@impz/api';
import { pruneEvents } from '@impz/durable';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { ignoreRejection } from '@zgeoff/std';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { appendImpEvent } from '../../platform/db/append-imp-event';
import { createImage } from '../../platform/db/create-image';
import { createImp, updateImpActivity } from '../../platform/db/list-imps';
import { openDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { buildMockGovernorDecision } from '../../test-utils/vm/build-mock-governor-decision';
import { openEventStream } from './open-event-stream';
import { readApiEvent } from './read-api-event';

type StreamOptions = Partial<Parameters<typeof openEventStream>[0]>;

async function setupTest() {
  const database = await createTestDatabase();

  const db = database.db;

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = mkdtempSync(join(tmpdir(), 'imp-event-stream-'));

  stack.defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const views = {
    readFull: () => Promise.reject(new Error('a decision presents no imp')),
    readRecord: () => {
      throw new Error('a decision presents no imp');
    },
  };

  return {
    db,
    directory,
    stack,
    views,
    open: (options: StreamOptions = {}) =>
      openEventStream({
        cursor: {},
        changes: db.log.changes,
        readHead: db.log.readHead,
        readLogID: db.log.readLogID,
        readAfter: db.log.readAfter,
        readSnapshot: () => Promise.resolve([]),
        present: (event, logID) => {
          invariant(event.ev === 'GovernorDecision');

          return readApiEvent(event, views, logID);
        },
        endsAt: null,
        now: () => Date.UTC(2026, 9, 2, 12),
        ...options,
      }),
  };
}

test('it sends the snapshot, then each event written after the stream opened', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const snapshot = buildMockGovernorDecision({ name: 'snapshot' });

  const stream = ctx.open({
    readSnapshot: () => Promise.resolve([snapshot]),
    signal: controller.signal,
  });

  const first = await stream.next();

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'later',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2, 12),
  );

  const second = await stream.next();

  controller.abort();

  expect(first).toStrictEqual({ done: false, value: snapshot });

  expect(second).toStrictEqual({
    done: false,
    value: {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date(Date.UTC(2026, 9, 2, 12)),
      seq: 1,
      logId: expect.toBeString(),
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'later',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  });
});

test('it sends an event written while the snapshot is read after the snapshot', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const snapshot = buildMockGovernorDecision({ name: 'snapshot' });

  const stream = ctx.open({
    readSnapshot: async () => {
      await ctx.db.log.write(
        {
          ev: 'GovernorDecision',
          impId: 'imp-1',
          decision: 'admitted',
          name: 'during',
          trigger: 'wake',
          usedMib: 512,
          budgetMib: 4096,
        },
        Date.UTC(2026, 9, 2, 12),
      );

      return [snapshot];
    },
    signal: controller.signal,
  });

  const sent = [await stream.next(), await stream.next()];

  controller.abort();

  expect(sent).toMatchObject([
    { done: false, value: { name: 'snapshot' } },
    { done: false, value: { name: 'during' } },
  ]);
});

test('it sends every event to a reader 1,200 events behind, over three pages', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  // the snapshot read comes after the stream holds its cursor, so these events all follow it
  const stream = ctx.open({
    readSnapshot: async () => {
      await withImpTransaction(ctx.db, async (trx) => {
        for (let count = 1; count <= 1200; count += 1) {
          await appendImpEvent(
            trx,
            {
              ev: 'GovernorDecision',
              impId: 'imp-1',
              decision: 'admitted',
              name: `imp-${String(count)}`,
              trigger: 'wake',
              usedMib: 512,
              budgetMib: 4096,
            },
            Date.UTC(2026, 9, 2, 12),
          );
        }
      });

      return [];
    },
    signal: controller.signal,
  });

  const sent: ImpEvent[] = [];

  for (let count = 1; count <= 1200; count += 1) {
    const next = await stream.next();

    invariant(next.done !== true);

    sent.push(next.value);
  }

  controller.abort();

  expect(sent).toStrictEqual(
    Array.from({ length: 1200 }, (_unused, index) => ({
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date(Date.UTC(2026, 9, 2, 12)),
      seq: index + 1,
      logId: expect.toBeString(),
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: `imp-${String(index + 1)}`,
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    })),
  );
});

test('it waits on one change at a time while it reads a backlog of several pages', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const next = mock(ctx.db.log.changes.next);

  const stream = ctx.open({
    changes: { notify: ctx.db.log.changes.notify, next },
    readAfter: (after) => ctx.db.log.readAfter(after, 2),
    readSnapshot: async () => {
      await withImpTransaction(ctx.db, async (trx) => {
        for (let count = 1; count <= 6; count += 1) {
          await appendImpEvent(
            trx,
            {
              ev: 'GovernorDecision',
              impId: 'imp-1',
              decision: 'admitted',
              name: `imp-${String(count)}`,
              trigger: 'wake',
              usedMib: 512,
              budgetMib: 4096,
            },
            Date.UTC(2026, 9, 2, 12),
          );
        }
      });

      return [];
    },
    signal: controller.signal,
  });

  for (let count = 1; count <= 6; count += 1) {
    await stream.next();
  }

  const waiting = stream.next();

  controller.abort();

  await waiting;

  expect(next).toHaveBeenCalledOnce();
});

test('it leaves out the events its reader may not see', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const stream = ctx.open({
    readSnapshot: async () => {
      for (const name of ['hidden', 'shown']) {
        await ctx.db.log.write(
          {
            ev: 'GovernorDecision',
            impId: 'imp-1',
            decision: 'admitted',
            name,
            trigger: 'wake',
            usedMib: 512,
            budgetMib: 4096,
          },
          Date.UTC(2026, 9, 2, 12),
        );
      }

      return [];
    },
    signal: controller.signal,
    accepts: (event) => event.ev === 'GovernorDecision' && event.name !== 'hidden',
  });

  const sent = await stream.next();

  controller.abort();

  expect(sent).toMatchObject({ done: false, value: { name: 'shown', seq: 2 } });
});

test('it sends nothing when its signal aborts while the reader’s filter is still deciding', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const deciding = Promise.withResolvers<boolean>();
  const asked = Promise.withResolvers<void>();

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'late',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2, 12),
  );

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 0, logId: logID },
    signal: controller.signal,
    accepts: () => {
      asked.resolve();

      return deciding.promise;
    },
  });

  const sending = stream.next();

  await asked.promise;

  controller.abort();
  deciding.resolve(true);

  const result = await sending;

  expect(result).toMatchObject({ done: true });
});

// Measured on Bun: the race over the verdict and the abort settles within two microtasks of the
// verdict, and the event leaves at five, so an abort two to four hops later falls between them
test.each([2, 3, 4])(
  'it sends nothing when its signal aborts %i microtasks after the reader’s filter allowed the event',
  async (hops) => {
    const ctx = await setupTest();

    const controller = new AbortController();

    await ctx.db.log.write(
      {
        ev: 'GovernorDecision',
        impId: 'imp-1',
        decision: 'admitted',
        name: 'late',
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
      Date.UTC(2026, 9, 2, 12),
    );

    const logID = await ctx.db.log.readLogID();

    const stream = ctx.open({
      cursor: { after: 0, logId: logID },
      signal: controller.signal,
      accepts: () => {
        const allowed = Promise.resolve(true);

        const abortLater = async (): Promise<void> => {
          await allowed;

          for (let hop = 0; hop < hops; hop++) {
            await Promise.resolve();
          }

          controller.abort();
        };

        ignoreRejection(abortLater(), 'the abort shows in the result that the test reads');

        return allowed;
      },
    });

    const result = await stream.next();

    expect(result).toStrictEqual({ done: true, value: undefined });
  },
);

test('it sends the position past a page whose last events its reader may not see', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  for (const name of ['shown', 'hidden']) {
    await ctx.db.log.write(
      {
        ev: 'GovernorDecision',
        impId: 'imp-1',
        decision: 'admitted',
        name,
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
      Date.UTC(2026, 9, 2, 12),
    );
  }

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 0, logId: logID },
    signal: controller.signal,
    accepts: (event) => event.ev === 'GovernorDecision' && event.name !== 'hidden',
  });

  const sent = [await stream.next(), await stream.next()];

  controller.abort();

  expect(sent).toMatchObject([
    { done: false, value: { name: 'shown', seq: 1 } },
    { done: false, value: { ev: 'Position', seq: 2 } },
  ]);
});

test('it sends a stream opened with no cursor no position, after the snapshot or past a hidden event', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const stream = ctx.open({
    readSnapshot: async () => {
      for (const name of ['shown', 'hidden']) {
        await ctx.db.log.write(
          {
            ev: 'GovernorDecision',
            impId: 'imp-1',
            decision: 'admitted',
            name,
            trigger: 'wake',
            usedMib: 512,
            budgetMib: 4096,
          },
          Date.UTC(2026, 9, 2, 12),
        );
      }

      return [buildMockGovernorDecision({ name: 'snapshot' })];
    },
    signal: controller.signal,
    accepts: (event) => event.ev === 'GovernorDecision' && event.name !== 'hidden',
  });

  const sent = [await stream.next(), await stream.next()];

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'later',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2, 12),
  );

  const later = await stream.next();

  controller.abort();

  expect([...sent, later]).toMatchObject([
    { done: false, value: { name: 'snapshot' } },
    { done: false, value: { name: 'shown', seq: 1 } },
    { done: false, value: { name: 'later', seq: 3 } },
  ]);
});

test('it sends a reset and a new snapshot when a prune passes the cursor it resumed from', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 0, logId: logID },
    readSnapshot: (head) =>
      Promise.resolve([buildMockGovernorDecision({ name: 'snapshot', seq: head, logId: logID })]),
    signal: controller.signal,
  });

  const waiting = stream.next();

  await withImpTransaction(ctx.db, async (trx) => {
    await appendImpEvent(
      trx,
      {
        ev: 'GovernorDecision',
        impId: 'imp-1',
        decision: 'admitted',
        name: 'pruned',
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
      Date.UTC(2026, 8, 1),
    );

    await pruneEvents(trx, Date.UTC(2026, 9, 2, 12));
  });

  const sent = [await waiting, await stream.next(), await stream.next()];

  controller.abort();

  expect(sent).toStrictEqual([
    {
      done: false,
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      value: { v: 1, at: new Date(Date.UTC(2026, 9, 2, 12)), seq: 1, logId: logID, ev: 'Reset' },
    },
    { done: false, value: expect.objectContaining({ name: 'snapshot', seq: 1 }) },
    {
      done: false,
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      value: { v: 1, at: new Date(Date.UTC(2026, 9, 2, 12)), seq: 1, logId: logID, ev: 'Position' },
    },
  ]);
});

test('it ends when a prune passes the place of a stream opened with no cursor', async () => {
  const ctx = await setupTest();

  const stream = ctx.open({
    readSnapshot: async () => {
      await withImpTransaction(ctx.db, async (trx) => {
        await appendImpEvent(
          trx,
          {
            ev: 'GovernorDecision',
            impId: 'imp-1',
            decision: 'admitted',
            name: 'pruned',
            trigger: 'wake',
            usedMib: 512,
            budgetMib: 4096,
          },
          Date.UTC(2026, 8, 1),
        );

        await pruneEvents(trx, Date.UTC(2026, 9, 2, 12));
      });

      return [];
    },
  });

  const streamed = await Array.fromAsync(stream);

  expect(streamed).toStrictEqual([]);
});

test('it resumes after its cursor with no snapshot', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  for (const name of ['seen', 'missed']) {
    await ctx.db.log.write(
      {
        ev: 'GovernorDecision',
        impId: 'imp-1',
        decision: 'admitted',
        name,
        trigger: 'wake',
        usedMib: 512,
        budgetMib: 4096,
      },
      Date.UTC(2026, 9, 2, 12),
    );
  }

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 1, logId: logID },
    readSnapshot: () => Promise.reject(new Error('a resume reads no snapshot')),
    signal: controller.signal,
  });

  const first = await stream.next();

  controller.abort();

  expect(first).toStrictEqual({
    done: false,
    value: {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date(Date.UTC(2026, 9, 2, 12)),
      seq: 2,
      logId: logID,
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'missed',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
  });
});

test.each([
  { title: 'another log ID', cursor: { after: 0, logId: 'log-from-a-restored-copy' } },
  { title: 'a seq past the head', cursor: { after: 9 } },
])('it sends a reset, then the snapshot, for a cursor with $title', async (row) => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const stream = ctx.open({
    cursor: row.cursor,
    readSnapshot: (head, logID) =>
      Promise.resolve([buildMockGovernorDecision({ name: 'snapshot', seq: head, logId: logID })]),
    signal: controller.signal,
  });

  const sent = [await stream.next(), await stream.next()];

  controller.abort();

  const logID = await ctx.db.log.readLogID();

  expect(sent).toStrictEqual([
    {
      done: false,
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      value: { v: 1, at: new Date(Date.UTC(2026, 9, 2, 12)), seq: 0, logId: logID, ev: 'Reset' },
    },
    { done: false, value: expect.objectContaining({ name: 'snapshot', seq: 0, logId: logID }) },
  ]);
});

test('it sends a reset to a cursor from before an impd that logs no events changed an imp', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directory, 'imp.sqlite');

  const upgraded = await openDatabase(path, () => Date.UTC(2026, 8, 30));

  ctx.stack.defer(() => upgraded.destroy());

  const image = await createImage(upgraded, buildMockNewImage());

  const imp = await createImp(
    upgraded,
    buildMockNewImp({ name: 'quiet-heron', imageName: image.name, imageArtifactId: image.id }),
  );

  const cursor = { after: await upgraded.log.readHead(), logId: await upgraded.log.readLogID() };

  await upgraded.destroy();

  const older = createUnmigratedDatabase(path);

  ctx.stack.defer(() => older.destroy());

  await updateImpActivity(older, imp.id, new Date(Date.UTC(2026, 9, 1)));

  await older.destroy();

  const reupgraded = await openDatabase(path, Date.now);

  ctx.stack.defer(() => reupgraded.destroy());

  await reupgraded.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'quiet-heron',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2),
  );

  const controller = new AbortController();

  const stream = ctx.open({
    cursor,
    changes: reupgraded.log.changes,
    readHead: reupgraded.log.readHead,
    readLogID: reupgraded.log.readLogID,
    readAfter: reupgraded.log.readAfter,
    signal: controller.signal,
  });

  const sent = await stream.next();

  controller.abort();

  const logID = await reupgraded.log.readLogID();

  expect(sent).toStrictEqual({
    done: false,
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    value: { v: 1, at: new Date(Date.UTC(2026, 9, 2, 12)), seq: 2, logId: logID, ev: 'Reset' },
  });
});

test('it sends a reset, then the snapshot, for a cursor older than the oldest event it keeps', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'pruned',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 8, 1),
  );

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'kept',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2, 12),
  );

  await withImpTransaction(ctx.db, (trx) => pruneEvents(trx, Date.UTC(2026, 9, 2, 12)));

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 0, logId: logID },
    readSnapshot: (head) =>
      Promise.resolve([buildMockGovernorDecision({ name: 'snapshot', seq: head, logId: logID })]),
    signal: controller.signal,
  });

  const sent = [await stream.next(), await stream.next()];

  controller.abort();

  expect(sent).toStrictEqual([
    {
      done: false,
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      value: { v: 1, at: new Date(Date.UTC(2026, 9, 2, 12)), seq: 2, logId: logID, ev: 'Reset' },
    },
    { done: false, value: expect.objectContaining({ name: 'snapshot', seq: 2 }) },
  ]);
});

test('it ends at its abort', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const snapshot = buildMockGovernorDecision();

  const stream = ctx.open({
    readSnapshot: () => Promise.resolve([snapshot]),
    signal: controller.signal,
  });

  const first = await stream.next();

  const waiting = stream.next();

  controller.abort();

  const last = await waiting;

  expect(first).toStrictEqual({ done: false, value: snapshot });
  expect(last).toStrictEqual({ done: true, value: undefined });
});

test('it ends when its signal aborts while the snapshot read is still pending', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const reading = Promise.withResolvers<readonly ImpEvent[]>();
  const asked = Promise.withResolvers<void>();

  const stream = ctx.open({
    readSnapshot: () => {
      asked.resolve();

      return reading.promise;
    },
    signal: controller.signal,
  });

  const sending = stream.next();

  await asked.promise;

  controller.abort();

  const result = await sending;

  expect(result).toStrictEqual({ done: true, value: undefined });
});

test('it sends nothing when its signal was already aborted before it opened', async () => {
  const ctx = await setupTest();

  const readSnapshot = mock(() => Promise.resolve([buildMockGovernorDecision()]));
  const stream = ctx.open({ readSnapshot, signal: AbortSignal.abort() });

  const result = await stream.next();

  expect(result).toStrictEqual({ done: true, value: undefined });
  expect(readSnapshot).not.toHaveBeenCalled();
});

test('it sends no more of the snapshot once its signal aborts between two snapshot events', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const first = buildMockGovernorDecision({ name: 'first' });

  const stream = ctx.open({
    readSnapshot: () => Promise.resolve([first, buildMockGovernorDecision({ name: 'second' })]),
    signal: controller.signal,
  });

  await stream.next();

  controller.abort();

  const result = await stream.next();

  expect(result).toStrictEqual({ done: true, value: undefined });
});

test('it ends at its end time', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();

  const stream = ctx.open({
    endsAt: Date.UTC(2026, 9, 2, 12) + 50,
    startTimer: timers.schedule,
  });

  const waiting = stream.next();

  expect(timers.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(timers);

  fireNextTimer(timers);

  const last = await waiting;

  expect(pendingMs).toBe(50);
  expect(last).toStrictEqual({ done: true, value: undefined });
  expect(readNextDelayMs(timers)).toBeNull();
});

test('it stays open when the longest timer fires short of a 30-day end, and waits out the rest', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const timers = createFakeClock();
  const snapshot = buildMockGovernorDecision();
  const clock = { at: Date.UTC(2026, 9, 2, 12) };

  const stream = ctx.open({
    readSnapshot: () => Promise.resolve([snapshot]),
    signal: controller.signal,
    endsAt: Date.UTC(2026, 9, 2, 12) + 30 * 86_400_000,
    now: () => clock.at,
    startTimer: timers.schedule,
  });

  const first = await stream.next();

  expect(timers.countPending()).toBe(1);

  const clampedMs = readNextDelayMs(timers);

  clock.at = Date.UTC(2026, 9, 2, 12) + 2 ** 31 - 1;

  fireNextTimer(timers);

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'later',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    clock.at,
  );

  const second = await stream.next();

  expect(timers.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(timers);

  controller.abort();

  expect(first).toStrictEqual({ done: false, value: snapshot });

  // setTimeout's longest delay: a longer one would fire at once
  expect(clampedMs).toBe(2 ** 31 - 1);
  expect(second).toMatchObject({ done: false, value: { name: 'later' } });

  // 30 days (2_592_000_000 ms) less the longest delay already waited
  expect(pendingMs).toBe(444_516_353);
});

test('it ends at a 30-day end once the timer after the longest one fires', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();
  const snapshot = buildMockGovernorDecision();
  const clock = { at: Date.UTC(2026, 9, 2, 12) };

  const stream = ctx.open({
    readSnapshot: () => Promise.resolve([snapshot]),
    endsAt: Date.UTC(2026, 9, 2, 12) + 30 * 86_400_000,
    now: () => clock.at,
    startTimer: timers.schedule,
  });

  await stream.next();

  clock.at = Date.UTC(2026, 9, 2, 12) + 2 ** 31 - 1;

  fireNextTimer(timers);

  clock.at = Date.UTC(2026, 9, 2, 12) + 30 * 86_400_000;

  fireNextTimer(timers);

  const last = await stream.next();

  expect(last).toStrictEqual({ done: true, value: undefined });
  expect(readNextDelayMs(timers)).toBeNull();
});

test('it ends when its signal aborts while the reader’s filter is still waiting', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const asked = Promise.withResolvers<void>();

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'late',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2, 12),
  );

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 0, logId: logID },
    signal: controller.signal,
    accepts: () => {
      asked.resolve();

      return new Promise<boolean>(() => {});
    },
  });

  const sending = stream.next();

  await asked.promise;

  controller.abort();

  const result = await sending;

  expect(result).toMatchObject({ done: true });
});

test('it never starts the reader’s filter for an event after its signal aborted while the event was presented', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const filtered: string[] = [];

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'late',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 9, 2, 12),
  );

  const logID = await ctx.db.log.readLogID();

  const stream = ctx.open({
    cursor: { after: 0, logId: logID },
    signal: controller.signal,
    present: (event, id) => {
      controller.abort();

      invariant(event.ev === 'GovernorDecision');

      return readApiEvent(event, ctx.views, id);
    },
    accepts: () => {
      filtered.push('asked');

      return true;
    },
  });

  const result = await stream.next();

  expect({ result, filtered }).toMatchObject({ result: { done: true }, filtered: [] });
});

test('it sends no reset to a cursor past the head when its signal was already aborted', async () => {
  const ctx = await setupTest();

  const stream = ctx.open({ cursor: { after: 9 }, signal: AbortSignal.abort() });

  const result = await stream.next();

  expect(result).toStrictEqual({ done: true, value: undefined });
});

test('it sends no reset when its signal aborts while it reads the head after a prune', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  let reads = 0;

  const stream = ctx.open({
    cursor: { after: 0 },
    signal: controller.signal,
    readHead: async () => {
      reads += 1;

      const head = await ctx.db.log.readHead();

      if (reads === 2) {
        controller.abort();
      }

      return head;
    },
  });

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'pruned',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    Date.UTC(2026, 8, 1),
  );

  await withImpTransaction(ctx.db, (trx) => pruneEvents(trx, Date.UTC(2026, 9, 2, 12)));

  const result = await stream.next();

  expect({ result, reads }).toStrictEqual({ result: { done: true, value: undefined }, reads: 2 });
});
