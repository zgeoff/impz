import { expect, onTestFinished, test } from 'bun:test';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { createTempDir } from '@zgeoff/testing/fs';
import { createMoveLife } from './create-move-life';
import { createStubStartTimer } from './create-stub-start-timer';

function setupTest() {
  const timers = createStubStartTimer();
  const life = createMoveLife(() => false, timers.startTimer);

  onTestFinished(life.unwind);

  life.arm();

  return { ...life, timers };
}

test('it delivers a live peer deadline once and cancels a completed request', () => {
  const ctx = setupTest();
  const fired: string[] = [];

  ctx.startTimer(() => {
    fired.push('expired');
  }, 200);

  const cancel = ctx.startTimer(() => {
    fired.push('cancelled');
  }, 100);

  cancel();

  const waiting = ctx.timers.readWaiting();
  const before = [...fired];

  ctx.timers.started[1]?.fire();
  ctx.timers.started[0]?.fire();
  ctx.timers.started[0]?.fire();

  expect({ waiting: waiting.map((timer) => timer.durationMs), before, fired }).toStrictEqual({
    waiting: [200],
    before: [],
    fired: ['expired'],
  });
});

test('it waits for the last write to an open file and keeps its caller parked', async () => {
  const ctx = setupTest();
  const path = join(createTempDir('move-write-').path, 'disk');
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const writing = ctx.wrapWrite('writeArtifactTree', async () => {
    const file = await open(path, 'w');

    try {
      await file.write('A');

      ready.resolve();

      await release.promise;

      await file.write('B');
    } finally {
      await file.close();
    }
  });

  ignoreRejection(writing, 'the interrupted writer fails once it unwinds');

  await ready.promise;

  ctx.stop();

  const handoff = ctx.waitForFiles();

  await ctx.stopped;

  const beforeRelease = Bun.peek.status(handoff);

  release.resolve();

  await handoff;

  const disk = await readFile(path, 'utf8');

  expect({ beforeRelease, disk, caller: Bun.peek.status(writing) }).toStrictEqual({
    beforeRelease: 'pending',
    disk: 'AB',
    caller: 'pending',
  });
});

test('it keeps a partial copy when interrupted before the full copy', async () => {
  const ctx = createMoveLife(
    (point) => point.kind === 'driver' && point.method === 'cloneFile' && point.moment === 'after',
  );

  onTestFinished(ctx.unwind);

  ctx.arm();

  const disk = join(createTempDir('move-partial-').path, 'disk');

  const writing = ctx.wrapWrite('openArtifactTree', async () => {
    await ctx.wrapCall('cloneFile', () => Bun.write(disk, 'A'));
    await Bun.write(disk, 'AB');
  });

  ignoreRejection(writing, 'the interrupted copy fails once it unwinds');

  await ctx.waitForFiles();

  const bytes = await readFile(disk, 'utf8');

  expect({ bytes, caller: Bun.peek.status(writing), cut: ctx.trace.at(-1) }).toStrictEqual({
    bytes: 'A',
    caller: 'pending',
    cut: { kind: 'driver', method: 'cloneFile', moment: 'after' },
  });
});

test('it can restart while an interrupted file transfer waits for a peer that never answers', async () => {
  const ctx = setupTest();
  const sent = Promise.withResolvers<void>();
  const peer = Promise.withResolvers<Response>();
  const resumed: string[] = [];

  const writing = ctx.wrapWrite('writeArtifactTree', async () => {
    ctx.startTimer(() => {
      peer.resolve(new Response());
    }, 300);

    await ctx.send(() => {
      sent.resolve();

      return peer.promise;
    });

    resumed.push('write');
  });

  ignoreRejection(writing, 'the interrupted writer fails once it unwinds');

  await sent.promise;

  ctx.stop();

  await ctx.waitForFiles();

  ctx.timers.started[0]?.fire();
  const afterDeadline = Bun.peek.status(peer.promise);

  peer.resolve(new Response());

  await peer.promise;

  expect({
    waiting: ctx.timers.readWaiting(),
    afterDeadline,
    resumed,
    caller: Bun.peek.status(writing),
  }).toStrictEqual({
    waiting: [],
    afterDeadline: 'pending',
    resumed: [],
    caller: 'pending',
  });
});

test('it parks a receiver that dies while reading the next disk bytes outside a storage call', async () => {
  const ctx = setupTest();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();

  const body = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        requested.resolve();

        await release.promise;

        controller.enqueue(Uint8Array.of(65));
        controller.close();
        delivered.resolve();
      },
    },
    { highWaterMark: 0 },
  );

  const response = await ctx.send(() => Promise.resolve(new Response(body)));

  const reading = toSettledResult(response.text());

  await requested.promise;

  ctx.stop();

  await ctx.waitForFiles();

  release.resolve();

  await delivered.promise;

  const before = Bun.peek.status(reading);

  ctx.unwind();

  const after = await reading;

  expect({ before, after }).toStrictEqual({
    before: 'pending',
    after: { status: 'rejected', reason: new Error('the killed program unwinds') },
  });
});

test('it breaks a dead sender’s answer so the live peer can retry the read', async () => {
  const ctx = setupTest();

  const response = await ctx.answer(() => Promise.resolve(new Response('remaining')));

  ctx.stop();

  await ctx.waitForFiles();

  await expect(response.text()).rejects.toThrow('the connection was cut');
});
