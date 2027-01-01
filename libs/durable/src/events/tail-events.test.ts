import { expect, mock, test } from 'bun:test';
import { sql } from 'kysely';
import { createChangeSignal } from '../operations/create-change-signal';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { appendEvent } from './append-event';
import { pruneEvents } from './prune-events';
import { readEventsAfter } from './read-events-after';
import type { StoredEvent } from './read-events-after';
import { tailEvents } from './tail-events';
import type { EventLogPage } from './tail-events';

async function setupTest() {
  const database = await createTestDurableDatabase();

  const db = database.db;
  const changes = createChangeSignal();

  const readPage = async (after: number): Promise<EventLogPage<StoredEvent>> => {
    const read = await readEventsAfter(db, { after, limit: 2 });

    return read.kind === 'reset'
      ? read
      : {
          ...read,
          throughSeq: read.events.at(-1)?.seq ?? after,
          hasMore: read.events.length === 2,
        };
  };

  return {
    db,
    addNote: async (targetId: string) => {
      await appendEvent(db, {
        at: 1_800_000_000_000,
        kind: 'note.added',
        targetId,
        operationId: null,
        payload: {},
      });

      changes.notify();
    },
    tail: (signal: AbortSignal, onReadError?: (error: unknown) => void) =>
      tailEvents({
        changes,
        readAfter: readPage,
        after: 0,
        signal,
        ...(onReadError !== undefined && { onReadError }),
      }),
  };
}

test('it yields each page of the backlog, then the page a later commit adds', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  await ctx.addNote('first');
  await ctx.addNote('second');
  await ctx.addNote('third');

  const pages = ctx.tail(controller.signal);
  const backlog = [await pages.next(), await pages.next()];
  const later = pages.next();

  await ctx.addNote('later');

  const added = await later;

  controller.abort();

  const event = { at: 1_800_000_000_000, kind: 'note.added', operationId: null, payload: {} };

  expect([...backlog, added]).toStrictEqual([
    {
      done: false,
      value: [
        { ...event, targetId: 'first', seq: 1 },
        { ...event, targetId: 'second', seq: 2 },
      ],
    },
    { done: false, value: [{ ...event, targetId: 'third', seq: 3 }] },
    { done: false, value: [{ ...event, targetId: 'later', seq: 4 }] },
  ]);
});

test('it returns the reset when a prune passes its cursor', async () => {
  const ctx = await setupTest();

  await ctx.addNote('pruned');
  await ctx.addNote('pruned-too');

  const weekLaterMs = 1_800_000_000_000 + 8 * 86_400_000;

  await ctx.db.transaction().execute((trx) => pruneEvents(trx, weekLaterMs));

  const step = await ctx.tail(new AbortController().signal).next();

  expect(step).toStrictEqual({ done: true, value: { kind: 'reset', prunedThrough: 2 } });
});

test('it returns null once its signal aborts', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const waiting = ctx.tail(controller.signal).next();

  controller.abort();

  const step = await waiting;

  expect(step).toStrictEqual({ done: true, value: null });
});

test('it reports a failed read, and reads again after the next commit', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const onReadError = mock<(error: unknown) => void>(() => {});

  await sql`ALTER TABLE events RENAME TO events_away`.execute(ctx.db);

  const pages = ctx.tail(controller.signal, onReadError);
  const next = pages.next();

  await sql`ALTER TABLE events_away RENAME TO events`.execute(ctx.db);
  await ctx.addNote('after');

  const step = await next;

  controller.abort();

  expect({ step, reports: onReadError.mock.calls.length }).toStrictEqual({
    step: {
      done: false,
      value: [
        {
          seq: 1,
          at: 1_800_000_000_000,
          kind: 'note.added',
          targetId: 'after',
          operationId: null,
          payload: {},
        },
      ],
    },
    reports: 1,
  });
});

test('it ends with the failure of a read when nothing takes it', async () => {
  const ctx = await setupTest();

  await sql`ALTER TABLE events RENAME TO events_away`.execute(ctx.db);

  await expect(ctx.tail(new AbortController().signal).next()).rejects.toThrow(/events/u);
});
