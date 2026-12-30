import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildNextChanges } from './build-next-changes';
import type { ImpRecordEvent } from './read-logged-imps';

function setupTest() {
  const events: ImpRecordEvent[] = [];
  const mark = { prunedThrough: 0 };
  const reads: number[] = [];

  return {
    mark,
    reads,
    writeChange: (seq: number, id: string) => {
      const change: ImpRecordEvent = {
        seq,
        at: new Date(0),
        ev: 'ImpChanged',
        reason: 'woke',
        imp: buildMockImpRecord({ id }),
      };

      events.push(change);

      return change;
    },
    changes: buildNextChanges((after, limit) => {
      reads.push(after);

      if (after < mark.prunedThrough) {
        return Promise.resolve({ kind: 'reset', prunedThrough: mark.prunedThrough });
      }

      const page = events.filter((event) => event.seq > after).slice(0, limit);

      return Promise.resolve({
        kind: 'events',
        events: page,
        throughSeq: page.at(-1)?.seq ?? after,
        hasMore: page.length === limit,
      });
    }),
  };
}

test('it reads the first change of the imp after the event', async () => {
  const ctx = setupTest();

  ctx.writeChange(3, 'imp-1');
  ctx.writeChange(5, 'imp-2');

  const first = ctx.writeChange(6, 'imp-1');

  ctx.writeChange(7, 'imp-1');

  const next = await ctx.changes.readNext('imp-1', 4);

  expect(next).toStrictEqual({ kind: 'read', change: first });
});

test('it reads a change that landed after an earlier read, and no event twice', async () => {
  const ctx = setupTest();

  ctx.writeChange(5, 'imp-2');

  await ctx.changes.readNext('imp-1', 4);

  const landed = ctx.writeChange(6, 'imp-1');

  const next = await ctx.changes.readNext('imp-1', 4);

  expect({ next, reads: ctx.reads }).toStrictEqual({
    next: { kind: 'read', change: landed },
    reads: [4, 5],
  });
});

test('it reads unknown when a prune passed the event', async () => {
  const ctx = setupTest();

  ctx.mark.prunedThrough = 5;

  const next = await ctx.changes.readNext('imp-1', 4);

  expect(next).toStrictEqual({ kind: 'unknown' });
});

test('it reads unknown for an event after a change that it has already read ahead to', async () => {
  const ctx = setupTest();

  ctx.writeChange(6, 'imp-1');

  await ctx.changes.readNext('imp-1', 4);

  const next = await ctx.changes.readNext('imp-1', 7);

  expect(next).toStrictEqual({ kind: 'unknown' });
});
