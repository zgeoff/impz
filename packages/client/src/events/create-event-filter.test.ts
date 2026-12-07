import { expect, test } from 'bun:test';
import { EVENT_VERSION } from '@impz/api';
import type { ImpEvent } from '@impz/api';
import { buildMockCheckpoint } from '@impz/api/test-utils/build-mock-checkpoint';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { createEventFilter } from './create-event-filter';

function setupTest() {
  // oxlint-disable-next-line id-length -- `v` is the event format's version field
  const envelope = { v: EVENT_VERSION, at: new Date(), seq: 1, logId: 'log-a' } as const;

  const added: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ id: '01a24e1d-26dc-7388-b044-3b6233dd11e1', name: 'pr-52' }),
  };

  const checkpoint: ImpEvent = {
    ...envelope,
    ev: 'CheckpointAdded',
    name: 'pr-52',
    checkpoint: buildMockCheckpoint(),
  };

  const otherAdded: ImpEvent = {
    ...envelope,
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ id: 'other-id', name: 'dev' }),
  };

  const reset: ImpEvent = { ...envelope, ev: 'Reset' };
  const position: ImpEvent = { ...envelope, ev: 'Position' };

  return { added, checkpoint, otherAdded, reset, position };
}

test.each([
  { reference: undefined, delivered: [true, true, true] },
  { reference: 'pr-52', delivered: [true, true, false] },
  { reference: 'forge/pr-52', delivered: [true, true, false] },
  { reference: '01a24e1d-26dc-7388-b044-3b6233dd11e1', delivered: [true, true, false] },
  { reference: 'Not Valid', delivered: [false, false, false] },
])('it delivers the events $delivered of a watch of $reference', (row) => {
  const ctx = setupTest();
  const isDelivered = createEventFilter(row.reference);
  const answers = [ctx.added, ctx.checkpoint, ctx.otherAdded].map((event) => isDelivered(event));

  expect(answers).toStrictEqual([...row.delivered]);
});

test('it holds back an event of an ID until the imp events of that ID name the imp', () => {
  const ctx = setupTest();
  const isDelivered = createEventFilter('01a24e1d-26dc-7388-b044-3b6233dd11e1');
  const answers = [ctx.checkpoint, ctx.added, ctx.checkpoint].map((event) => isDelivered(event));

  expect(answers).toStrictEqual([false, true, true]);
});

test('it delivers a reset to a watch of one imp', () => {
  const ctx = setupTest();

  expect(createEventFilter('forge/pr-52')(ctx.reset)).toBe(true);
});

test('it drops a position from a watch of every imp', () => {
  const ctx = setupTest();

  expect(createEventFilter(undefined)(ctx.position)).toBe(false);
});
