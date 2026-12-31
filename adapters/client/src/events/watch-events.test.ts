import { expect, mock, onTestFinished, test } from 'bun:test';
import { Readable } from 'node:stream';
import { EVENT_VERSION } from '@impz/api';
import type { EventSnapshot, ImpEvent } from '@impz/api';
import { buildMockCheckpoint } from '@impz/api/test-utils/build-mock-checkpoint';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { UnknownProcedureError } from '../connection/unknown-procedure-error';
import { buildStubImpdError } from '../test-utils/build-stub-impd-error';
import { watchEvents } from './watch-events';
import type { EventSource, WatchEventsOptions } from './watch-events';

function setupTest() {
  return {
    snapshot: mock(() =>
      Promise.resolve<EventSnapshot>({ imps: [], position: { after: 11, logId: 'log-a' } }),
    ),
  };
}

test('it passes each event of the stream in order, then resolves once impd closes it', async () => {
  const ctx = setupTest();

  const added: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 12,
    logId: 'log-a',
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ name: 'box' }),
  };

  const changed: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 12,
    logId: 'log-a',
    ev: 'ImpChanged',
    reason: 'slept',
    imp: buildMockImp({ name: 'box', state: 'sleeping' }),
  };

  const onEvent = mock<(event: ImpEvent) => void>();

  await watchEvents(
    {
      events: {
        snapshot: ctx.snapshot,
        stream: () => Promise.resolve(Readable.from([added, changed])),
      },
    },
    { onEvent },
  );

  expect(onEvent.mock.calls).toStrictEqual([[added], [changed]]);
});

test('it passes only the events of the named imp', async () => {
  const ctx = setupTest();

  const other: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 12,
    logId: 'log-a',
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ name: 'other' }),
  };

  const added: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 12,
    logId: 'log-a',
    ev: 'ImpAdded',
    reason: 'created',
    imp: buildMockImp({ id: '01a24e1d-26dc-7388-b044-3b6233dd11e1', name: 'box' }),
  };

  const checkpoint: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 12,
    logId: 'log-a',
    ev: 'CheckpointAdded',
    name: 'box',
    impId: '01a24e1d-26dc-7388-b044-3b6233dd11e1',
    checkpoint: buildMockCheckpoint(),
  };

  const onEvent = mock<(event: ImpEvent) => void>();

  await watchEvents(
    {
      events: {
        snapshot: ctx.snapshot,
        stream: () => Promise.resolve(Readable.from([other, added, checkpoint])),
      },
    },
    { onEvent, name: 'box' },
  );

  expect(onEvent.mock.calls).toStrictEqual([[added], [checkpoint]]);
});

test.each([
  { title: 'every imp', name: undefined, passed: ['box', 'dev'] },
  { title: 'one imp', name: 'box', passed: ['box'] },
])('it passes $passed of the snapshot to a watch of $title, before it opens', async (row) => {
  const calls: unknown[] = [];

  await watchEvents(
    {
      events: {
        snapshot: () =>
          Promise.resolve({
            imps: [buildMockImp({ name: 'box' }), buildMockImp({ name: 'dev' })],
            position: { after: 11, logId: 'log-a' },
          }),
        stream: () => Promise.resolve(Readable.from([])),
      },
    },
    {
      onSnapshot: (attempt, snapshot) => {
        calls.push([attempt, snapshot.imps.map((imp) => imp.name), snapshot.position]);
      },
      onEvent: () => {},
      onOpen: () => {
        calls.push('open');
      },
      ...(row.name !== undefined && { name: row.name }),
    },
  );

  expect(calls).toStrictEqual([[1, row.passed, { after: 11, logId: 'log-a' }], 'open']);
});

test('it rejects with the snapshot’s failure when it has no reconnect', async () => {
  const failure = new TypeError('Unable to connect');

  const watching = watchEvents(
    {
      events: {
        snapshot: () => Promise.reject(failure),
        stream: () => Promise.resolve(Readable.from([])),
      },
    },
    { onEvent: () => {} },
  );

  await expect(watching).rejects.toBe(failure);
});

test('it reads the snapshot again after one fails, and opens no stream until it has one', async () => {
  const controller = new AbortController();

  const snapshots = buildStubAnswerQueue([
    () => Promise.reject(new TypeError('Unable to connect')),
    () => Promise.resolve<EventSnapshot>({ imps: [], position: { after: 20, logId: 'log-a' } }),
  ]);

  const stream = mock<EventSource['events']['stream']>(() => Promise.resolve(Readable.from([])));

  await watchEvents(
    { events: { snapshot: () => snapshots.next()(), stream } },
    {
      onEvent: () => {},
      onOpen: () => {
        controller.abort();
      },
      signal: controller.signal,
      reconnect: { delayMs: 1 },
    },
  );

  expect(stream.mock.calls.map((call) => call[0])).toStrictEqual([{ after: 20, logId: 'log-a' }]);
});

test.each([
  { title: 'every imp', name: undefined },
  { title: 'one imp', name: 'box' },
])('it skips an event kind it does not know in a watch of $title', async (row) => {
  const ctx = setupTest();

  const unknown = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 13,
    logId: 'log-a',
    ev: 'KilnFired',
    name: 'box',
  };

  const changed: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 14,
    logId: 'log-a',
    ev: 'ImpChanged',
    reason: 'slept',
    imp: buildMockImp({ name: 'box', state: 'sleeping' }),
  };

  const onEvent = mock<(event: ImpEvent) => void>();

  await watchEvents(
    {
      events: {
        snapshot: ctx.snapshot,
        stream: () => Promise.resolve(Readable.from([unknown, changed])),
      },
    },
    { onEvent, ...(row.name !== undefined && { name: row.name }) },
  );

  expect(onEvent).toHaveBeenCalledExactlyOnceWith(changed);
});

test('it takes a new snapshot at a reset, and opens the next stream after it', async () => {
  const reset: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 90,
    logId: 'log-b',
    ev: 'Reset',
  };

  const snapshots = buildStubAnswerQueue<EventSnapshot>([
    { imps: [], position: { after: 11, logId: 'log-a' } },
    { imps: [buildMockImp({ name: 'box' })], position: { after: 90, logId: 'log-b' } },
  ]);

  const streams = buildStubAnswerQueue([Readable.from([reset]), Readable.from([])]);
  const stream = mock<EventSource['events']['stream']>(() => Promise.resolve(streams.next()));
  const onEvent = mock<(event: ImpEvent) => void>();
  const onOpen = mock<(attempt: number) => void>();
  const passed: [number, string[]][] = [];

  await watchEvents(
    { events: { snapshot: () => Promise.resolve(snapshots.next()), stream } },
    {
      onSnapshot: (attempt, snapshot) => {
        passed.push([attempt, snapshot.imps.map((imp) => imp.name)]);
      },
      onEvent,
      onOpen: (attempt) => {
        onOpen(attempt);
      },
    },
  );

  expect(passed).toStrictEqual([
    [1, []],
    [2, ['box']],
  ]);

  expect(onOpen.mock.calls).toStrictEqual([[1], [2]]);

  expect(stream.mock.calls.map((call) => call[0])).toStrictEqual([
    { after: 11, logId: 'log-a' },
    { after: 90, logId: 'log-b' },
  ]);

  expect(onEvent).not.toHaveBeenCalled();
});

test('it rejects with the stream’s failure when it has no reconnect', async () => {
  const ctx = setupTest();

  const failure = new TypeError('Unable to connect');

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => Promise.reject(failure) } },
    { onEvent: () => {} },
  );

  await expect(watching).rejects.toBe(failure);
});

test('it opens a fresh stream after one ends, numbering each open', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const onOpen = mock<(attempt: number) => void>();

  const streams = buildStubAnswerQueue([
    () => Promise.resolve(Readable.from([])),
    () => Promise.reject(new TypeError('Unable to connect')),
    () => Promise.resolve(Readable.from([])),
  ]);

  await watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => streams.next()() } },
    {
      onEvent: () => {},
      onOpen: (attempt) => {
        onOpen(attempt);

        if (attempt === 3) {
          controller.abort();
        }
      },
      signal: controller.signal,
      reconnect: { delayMs: 1 },
    },
  );

  expect(onOpen.mock.calls).toStrictEqual([[1], [3]]);
  expect(streams.left).toBe(0);
});

test('it opens each later stream after the last event it read', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const changed: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 41,
    logId: 'log-a',
    ev: 'ImpChanged',
    reason: 'slept',
    imp: buildMockImp({ name: 'box', state: 'sleeping' }),
  };

  const streams = buildStubAnswerQueue([
    () => Promise.resolve(Readable.from([changed])),
    () => Promise.resolve(Readable.from([])),
  ]);

  const stream = mock<EventSource['events']['stream']>(() => streams.next()());

  await watchEvents(
    { events: { snapshot: ctx.snapshot, stream } },
    {
      onEvent: () => {},
      onOpen: (attempt) => {
        if (attempt === 2) {
          controller.abort();
        }
      },
      signal: controller.signal,
      reconnect: { delayMs: 1 },
    },
  );

  expect(stream.mock.calls.map((call) => call[0])).toStrictEqual([
    { after: 11, logId: 'log-a' },
    { after: 41, logId: 'log-a' },
  ]);
});

test('it opens the next stream after a position, and passes no position on', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const position: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 90,
    logId: 'log-a',
    ev: 'Position',
  };

  const streams = buildStubAnswerQueue([
    () => Promise.resolve(Readable.from([position])),
    () => Promise.resolve(Readable.from([])),
  ]);

  const stream = mock<EventSource['events']['stream']>(() => streams.next()());
  const onEvent = mock(() => {});

  await watchEvents(
    { events: { snapshot: ctx.snapshot, stream } },
    {
      onEvent,
      onOpen: (attempt) => {
        if (attempt === 2) {
          controller.abort();
        }
      },
      signal: controller.signal,
      reconnect: { delayMs: 1 },
    },
  );

  expect(stream.mock.calls.map((call) => call[0])).toStrictEqual([
    { after: 11, logId: 'log-a' },
    { after: 90, logId: 'log-a' },
  ]);

  expect(onEvent).not.toHaveBeenCalled();
});

test('it keeps its cursor through an event kind it does not know', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const changed: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 41,
    logId: 'log-a',
    ev: 'ImpChanged',
    reason: 'slept',
    imp: buildMockImp({ name: 'box', state: 'sleeping' }),
  };

  const unknown = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 90,
    logId: 'log-a',
    ev: 'KilnFired',
  };

  const streams = buildStubAnswerQueue([
    () => Promise.resolve(Readable.from([changed, unknown])),
    () => Promise.resolve(Readable.from([])),
  ]);

  const stream = mock<EventSource['events']['stream']>(() => streams.next()());

  await watchEvents(
    { events: { snapshot: ctx.snapshot, stream } },
    {
      onEvent: () => {},
      onOpen: (attempt) => {
        if (attempt === 2) {
          controller.abort();
        }
      },
      signal: controller.signal,
      reconnect: { delayMs: 1 },
    },
  );

  expect(stream.mock.calls.map((call) => call[0])).toStrictEqual([
    { after: 11, logId: 'log-a' },
    { after: 41, logId: 'log-a' },
  ]);
});

test('it opens at the snapshot again, with no new one, after a stream that sent nothing', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const onOpen = mock<NonNullable<WatchEventsOptions['onOpen']>>((attempt) => {
    if (attempt === 2) {
      controller.abort();
    }
  });

  await watchEvents(
    {
      events: { snapshot: ctx.snapshot, stream: () => Promise.resolve(Readable.from([])) },
    },
    { onEvent: () => {}, onOpen, signal: controller.signal, reconnect: { delayMs: 1 } },
  );

  expect(onOpen.mock.calls).toStrictEqual([
    [1, { after: 11, logId: 'log-a' }],
    [2, { after: 11, logId: 'log-a' }],
  ]);

  expect(ctx.snapshot).toHaveBeenCalledOnce();
});

test('it tells each open the cursor its stream starts at', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const changed: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 41,
    logId: 'log-a',
    ev: 'ImpChanged',
    reason: 'slept',
    imp: buildMockImp({ name: 'box', state: 'sleeping' }),
  };

  const streams = buildStubAnswerQueue([
    () => Promise.resolve(Readable.from([changed])),
    () => Promise.resolve(Readable.from([])),
  ]);

  const onOpen = mock<NonNullable<WatchEventsOptions['onOpen']>>((attempt) => {
    if (attempt === 2) {
      controller.abort();
    }
  });

  await watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => streams.next()() } },
    { onEvent: () => {}, onOpen, signal: controller.signal, reconnect: { delayMs: 1 } },
  );

  expect(onOpen.mock.calls).toStrictEqual([
    [1, { after: 11, logId: 'log-a' }],
    [2, { after: 41, logId: 'log-a' }],
  ]);
});

test('it ends with impd’s refusal of the stream, without opening another', async () => {
  const ctx = setupTest();
  const refusal = buildStubImpdError('FORBIDDEN');
  const stream = mock(() => Promise.reject(refusal));

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream } },
    { onEvent: () => {}, reconnect: { delayMs: 1 } },
  );

  await expect(watching).rejects.toBe(refusal);
});

test('it ends on an impd that has no event stream, without opening another', async () => {
  const ctx = setupTest();

  const missing = new UnknownProcedureError('events.stream');

  const stream = mock(() => Promise.reject(missing));

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream } },
    { onEvent: () => {}, reconnect: { delayMs: 1 } },
  );

  await expect(watching).toReject();

  expect(stream).toHaveBeenCalledOnce();
});

test('it ends with a failure the caller’s retry rule refuses', async () => {
  const ctx = setupTest();

  const failure = new TypeError('Unable to connect');

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => Promise.reject(failure) } },
    { onEvent: () => {}, reconnect: { delayMs: 1, shouldRetry: () => false } },
  );

  await expect(watching).rejects.toBe(failure);
});

test('it ends with what an event callback throws, even with a reconnect', async () => {
  const ctx = setupTest();

  const removed: ImpEvent = {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: new Date(),
    seq: 12,
    logId: 'log-a',
    ev: 'ImpRemoved',
    imp: buildMockImp({ name: 'box' }),
  };

  const failure = new Error('box was destroyed');

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => Promise.resolve(Readable.from([removed])) } },
    {
      onEvent: () => {
        throw failure;
      },
      reconnect: { delayMs: 1 },
    },
  );

  await expect(watching).rejects.toBe(failure);
});

test('it ends with what the open callback throws', async () => {
  const ctx = setupTest();
  const failure = buildStubImpdError('NOT_FOUND');

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => Promise.resolve(Readable.from([])) } },
    {
      onEvent: () => {},
      onOpen: () => Promise.reject(failure),
    },
  );

  await expect(watching).rejects.toBe(failure);
});

test('it closes the stream when the open callback throws', async () => {
  const ctx = setupTest();
  const close = mock(() => Promise.resolve({ done: true as const, value: undefined }));

  const stream: AsyncIterable<ImpEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined }),
      return: close,
    }),
  };

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => Promise.resolve(stream) } },
    {
      onEvent: () => {},
      onOpen: () => Promise.reject(new Error('the snapshot failed')),
    },
  );

  await Promise.allSettled([watching]);

  expect(close).toHaveBeenCalledTimes(1);
});

test('it ends with what the callback throws when closing the stream fails too', async () => {
  const ctx = setupTest();
  const unhandled = mock<(reason: unknown) => void>();

  process.on('unhandledRejection', unhandled);

  onTestFinished(() => {
    process.off('unhandledRejection', unhandled);
  });

  const failure = new Error('the snapshot failed');

  const stream: AsyncIterable<ImpEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined }),
      return: () => Promise.reject(new Error('the reader was already cancelled')),
    }),
  };

  const watching = watchEvents(
    { events: { snapshot: ctx.snapshot, stream: () => Promise.resolve(stream) } },
    {
      onEvent: () => {},
      onOpen: () => Promise.reject(failure),
    },
  );

  const [settled] = await Promise.allSettled([watching]);

  // one turn of the event loop, after which an unhandled rejection is reported
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  expect(settled).toStrictEqual({ status: 'rejected', reason: failure });
  expect(unhandled).not.toHaveBeenCalled();
});

test('it resolves once the signal aborts while it waits to reconnect', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const watching = watchEvents(
    {
      events: {
        snapshot: ctx.snapshot,
        stream: () => {
          controller.abort();

          return Promise.reject(new TypeError('Unable to connect'));
        },
      },
    },
    { onEvent: () => {}, signal: controller.signal, reconnect: { delayMs: 60_000 } },
  );

  await expect(watching).toResolve();
});
