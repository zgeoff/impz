import { expect, onTestFinished, test } from 'bun:test';
import { createTurnQueue } from './create-turn-queue';

test('#runExclusive refuses an already cancelled task without taking the key', async () => {
  const mutex = createTurnQueue();
  const signal = AbortSignal.abort(new Error('gone'));
  const task = mutex.runExclusive('a', () => Promise.resolve('unexpected'), signal);

  const tried = await mutex.tryRunExclusive('a', () => Promise.resolve('free'));

  await expect(task).rejects.toThrow('gone');

  expect(tried).toStrictEqual({ ran: true, value: 'free' });
});

test('#runExclusive ignores cancellation once work has begun', async () => {
  const mutex = createTurnQueue();

  const controller = new AbortController();

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const first = mutex.runExclusive('a', () => gate.promise);

  const next = mutex.runExclusive(
    'a',
    () => {
      controller.abort();

      return Promise.resolve('done');
    },
    controller.signal,
  );

  gate.resolve();

  await first;

  await expect(next).resolves.toBe('done');
});

test('#waitForAll drains the remaining queue after a middle waiter leaves', async () => {
  const mutex = createTurnQueue();

  const controller = new AbortController();

  const gate = Promise.withResolvers<void>();
  const log: string[] = [];

  onTestFinished(() => {
    gate.resolve();
  });

  const holder = mutex.runExclusive('a', async () => {
    await gate.promise;

    log.push('holder');
  });

  const cancelled = mutex.runExclusive(
    'a',
    () => Promise.resolve(log.push('cancelled')),
    controller.signal,
  );

  const last = mutex.runExclusive('a', () => Promise.resolve(log.push('last')));

  const draining = (async () => {
    await mutex.waitForAll();

    log.push('drained');
  })();

  controller.abort(new Error('gone'));

  await expect(cancelled).rejects.toThrow('gone');

  const queued = mutex.countQueued('a');
  const during = [...log];

  gate.resolve();

  await Promise.all([holder, last, draining]);

  expect({ queued, during, log }).toStrictEqual({
    queued: 2,
    during: [],
    log: ['holder', 'last', 'drained'],
  });
});

test('#runExclusive hands a failed turn to the oldest waiter and drains through later arrivals', async () => {
  const queue = createTurnQueue();
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];

  onTestFinished(() => {
    gate.resolve();
  });

  const holder = queue.runExclusive('ash', async () => {
    await gate.promise;

    throw new Error('boot failed');
  });

  const first = queue.runExclusive('ash', () => Promise.resolve(order.push('first')));

  const draining = (async () => {
    await queue.waitForAll();

    order.push('drained');
  })();

  const second = queue.runExclusive('ash', () => Promise.resolve(order.push('second')));

  const other = await queue.tryRunExclusive('oak', () => Promise.resolve('free'));

  gate.resolve();

  await expect(holder).rejects.toThrow('boot failed');

  await Promise.all([first, second, draining]);

  expect({ other, order, busy: queue.isLocked('ash') }).toStrictEqual({
    other: { ran: true, value: 'free' },
    order: ['first', 'second', 'drained'],
    busy: false,
  });
});

test('it permits a periodic sample across a repair and invalidates it on a queued lifecycle turn', async () => {
  const turns = createTurnQueue();
  const ordinary = turns.observe('maple');
  const sample = turns.observe('maple', true);

  onTestFinished(ordinary.end);
  onTestFinished(sample.end);

  await turns.tryRunExclusive('maple', () => Promise.resolve(), true);

  const afterRepair = { ordinary: ordinary.isFree(), sample: sample.isFree() };
  const release = Promise.withResolvers<void>();
  const repair = turns.tryRunExclusive('maple', () => release.promise, true);
  const activeRepair = sample.findRepair();

  const abort = new AbortController();

  const queued = turns.runExclusive('maple', () => Promise.resolve(), abort.signal);

  abort.abort(new Error('cancelled'));
  release.resolve();

  await expect(queued).rejects.toThrow('cancelled');

  await repair;

  expect(afterRepair).toStrictEqual({ ordinary: false, sample: true });
  expect(activeRepair).toBeInstanceOf(Promise);
  expect(sample.findRepair()).toBeNull();
  expect(sample.isFree()).toBeFalse();
});
