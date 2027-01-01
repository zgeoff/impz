import { expect, test } from 'bun:test';
import { buildMockCheckpoint } from '@impz/api/test-utils/build-mock-checkpoint';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { readApiEvent } from './read-api-event';
import { buildMockLoggedImp } from './test-utils/build-mock-logged-imp';

test.each(['created', 'appeared'] as const)('it presents an imp that is %s', async (reason) => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    {
      ev: 'ImpAdded',
      reason,
      imp: buildMockLoggedImp({ readFull: () => Promise.resolve(presented) }),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logID: 'log-a',
    ev: 'ImpAdded',
    reason,
    imp: presented,
  });
});

test('it keeps a change’s reason and detail', async () => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    {
      ev: 'ImpChanged',
      imp: buildMockLoggedImp({ readFull: () => Promise.resolve(presented) }),
      reason: 'booted',
      detail: { durationMs: 900 },
      was: null,
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logID: 'log-a',
    ev: 'ImpChanged',
    reason: 'booted',
    imp: presented,
    detail: { durationMs: 900 },
  });
});

test('it presents a removed imp', async () => {
  const presented = buildMockImp({ name: 'tidy-heron' });

  const event = await readApiEvent(
    {
      ev: 'ImpRemoved',
      cause: 'removed',
      imp: buildMockLoggedImp({ readFull: () => Promise.resolve(presented) }),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logID: 'log-a',
    ev: 'ImpRemoved',
    imp: presented,
  });
});

test('it presents an imp that left the caller’s sight as removed, as it was at the event', async () => {
  const presented = buildMockImp({ name: 'tidy-heron' });
  const shownAtMs: number[] = [];

  const event = await readApiEvent(
    {
      ev: 'ImpRemoved',
      cause: 'out-of-sight',
      imp: buildMockLoggedImp({
        showThen: (atMs) => {
          shownAtMs.push(atMs);

          return presented;
        },
      }),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    'log-a',
  );

  expect({ event, shownAtMs }).toStrictEqual({
    event: {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date(1_800_000_000_000),
      seq: 4,
      logID: 'log-a',
      ev: 'ImpRemoved',
      imp: presented,
    },
    shownAtMs: [1_800_000_000_000],
  });
});

test('it sends a part’s event as written, and reads no imp for it', async () => {
  const checkpoint = buildMockCheckpoint();

  const event = await readApiEvent(
    {
      ev: 'PartEvent',
      body: { ev: 'CheckpointAdded', name: 'tidy-heron', impID: 'imp-heron', checkpoint },
      imp: buildMockLoggedImp(),
      seq: 4,
      at: new Date(1_800_000_000_000),
    },
    'log-a',
  );

  expect(event).toStrictEqual({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: 1,
    at: new Date(1_800_000_000_000),
    seq: 4,
    logID: 'log-a',
    ev: 'CheckpointAdded',
    name: 'tidy-heron',
    impID: 'imp-heron',
    checkpoint,
  });
});
