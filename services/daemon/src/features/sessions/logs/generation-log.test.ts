import { expect, mock, onTestFinished, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
} from 'node:fs';
import { mkdtemp, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { ImpdError } from '../../../platform/errors/impd-error';
import { buildStubRoomCheck } from '../../../test-utils/vm/build-stub-room-check';
import {
  createGenerationLog,
  getGenerationBounds,
  loadGenerationLog,
  readGenerationMeta,
} from './generation-log';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const root = await mkdtemp(join(tmpdir(), 'imp-generation-log-'));

  stack.defer(() => rm(root, { recursive: true, force: true }));

  return { stack, directory: join(root, 'a'.repeat(32)) };
}

test('it keeps appended output in segments and drops the oldest past the bound', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 10,
      maxBytes: 20,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('0123456789abcdefghijKLMNO'));
  await log.commit();

  expect(readGenerationMeta(ctx.directory)?.segments).toStrictEqual([
    { start: 10, length: 10 },
    { start: 20, length: 5 },
  ]);

  expect(readFileSync(join(ctx.directory, '10.seg'), 'utf8')).toBe('abcdefghij');
  expect(readFileSync(join(ctx.directory, '20.seg'), 'utf8')).toBe('KLMNO');
  expect(readdirSync(ctx.directory).toSorted()).toStrictEqual(['10.seg', '20.seg', 'meta.json']);
});

test('it overwrites a partial uncounted write when the tap replays from the counted offset', async () => {
  const ctx = await setupTest();

  const segment = join(ctx.directory, '0.seg');

  const fault = new Error('EIO after a partial write');

  let interrupted = false;

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 10,
      maxBytes: 20,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
      withRoom: async (_bytes, write) => {
        await write();

        if (!interrupted) {
          interrupted = true;

          await truncate(segment, 2);

          throw fault;
        }
      },
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(log.abandon);

  const output = new TextEncoder().encode('ABCD');

  await expect(log.append(output)).rejects.toThrow(fault.message);

  expect(getGenerationBounds(log.readMeta()).logEnd).toBe(0);
  expect(readFileSync(segment, 'utf8')).toBe('AB');

  await log.append(output);
  await log.commit();

  expect(getGenerationBounds(log.readMeta()).logEnd).toBe(4);
  expect(readFileSync(segment, 'utf8')).toBe('ABCD');
});

test('it starts each offset a skip names as a new segment', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  log.skipTo(500);

  await log.append(new TextEncoder().encode('abc'));

  log.skipTo(900);

  await log.append(new TextEncoder().encode('xyz'));

  expect(log.readMeta().segments).toStrictEqual([
    { start: 500, length: 3 },
    { start: 900, length: 3 },
  ]);

  expect(getGenerationBounds(log.readMeta())).toStrictEqual({ logStart: 500, logEnd: 903 });
});

test('it cuts a torn tail back to what the meta counted when it loads a log', async () => {
  const ctx = await setupTest();

  const written = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    written.abandon();
  });

  await written.append(new TextEncoder().encode('counted'));
  await written.commit();

  appendFileSync(join(ctx.directory, '0.seg'), '\0\0garbage');
  appendFileSync(join(ctx.directory, '7.seg'), 'stray');

  written.abandon();

  const meta = readGenerationMeta(ctx.directory);

  invariant(meta);

  const reopened = await loadGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    meta,
  );

  ctx.stack.defer(() => {
    reopened.abandon();
  });

  expect(reopened.readMeta().segments).toStrictEqual([{ start: 0, length: 7 }]);
  expect(readFileSync(join(ctx.directory, '0.seg'), 'utf8')).toBe('counted');
  expect(readdirSync(ctx.directory).toSorted()).toStrictEqual(['0.seg', 'meta.json']);
});

test('it goes on in a new segment at the end of a loaded log', async () => {
  const ctx = await setupTest();

  const written = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    written.abandon();
  });

  await written.append(new TextEncoder().encode('counted'));
  await written.commit();

  written.abandon();

  const meta = readGenerationMeta(ctx.directory);

  invariant(meta);

  const reopened = await loadGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    meta,
  );

  ctx.stack.defer(() => {
    reopened.abandon();
  });

  await reopened.append(new TextEncoder().encode('+more'));
  await reopened.commit();

  expect(readFileSync(join(ctx.directory, '7.seg'), 'utf8')).toBe('+more');
  expect(getGenerationBounds(reopened.readMeta())).toStrictEqual({ logStart: 0, logEnd: 12 });
});

test('it keeps resumed output when the only counted segment was torn back to empty', async () => {
  const ctx = await setupTest();

  const options = {
    directory: ctx.directory,
    segmentBytes: 10,
    maxBytes: 20,
    requireRoom: () => Promise.resolve(),
    now: () => 1000,
  };

  const written = await createGenerationLog(options, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });

  ctx.stack.defer(written.abandon);

  await written.append(new TextEncoder().encode('counted'));
  await written.commit();

  written.abandon();

  const segment = join(ctx.directory, '0.seg');

  await truncate(segment, 0);

  const meta = readGenerationMeta(ctx.directory);

  invariant(meta);

  const reopened = await loadGenerationLog(options, meta);

  ctx.stack.defer(reopened.abandon);

  await reopened.append(new TextEncoder().encode('counted'));

  const removed = await reopened.removeOldestSegment();

  expect({ removed, segments: reopened.readMeta().segments }).toStrictEqual({
    removed: false,
    segments: [{ start: 0, length: 7 }],
  });

  expect(readFileSync(segment, 'utf8')).toBe('counted');
});

test('it keeps counted bytes when old metadata names their segment after an empty entry', async () => {
  const ctx = await setupTest();

  const options = {
    directory: ctx.directory,
    segmentBytes: 10,
    maxBytes: 20,
    requireRoom: () => Promise.resolve(),
    now: () => 1000,
  };

  const written = await createGenerationLog(options, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });

  ctx.stack.defer(written.abandon);
  written.skipTo(5);

  await written.append(new TextEncoder().encode('counted'));
  await written.commit();

  written.abandon();

  const meta = readGenerationMeta(ctx.directory);

  invariant(meta);

  const reopened = await loadGenerationLog(options, {
    ...meta,
    segments: [{ start: 5, length: 0 }, ...meta.segments],
  });

  ctx.stack.defer(reopened.abandon);

  expect({
    segments: readGenerationMeta(ctx.directory)?.segments,
    output: readFileSync(join(ctx.directory, '5.seg'), 'utf8'),
  }).toStrictEqual({ segments: [{ start: 5, length: 7 }], output: 'counted' });
});

test('it records the end, the exit code and the end time when the log finishes', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('bye'));
  await log.finish({ end: 3, exitCode: 0 });

  expect(readGenerationMeta(ctx.directory)).toStrictEqual({
    version: 1,
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    startedAt: 1000,
    origin: 0,
    segments: [{ start: 0, length: 3 }],
    state: 'ended',
    endedAt: 1000,
    end: 3,
    exitCode: 0,
  });
});

test('it keeps no output that comes after the log finished', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('bye'));
  await log.finish({ end: 3, exitCode: 0 });
  await log.append(new TextEncoder().encode('late'));

  expect(readGenerationMeta(ctx.directory)?.segments).toStrictEqual([{ start: 0, length: 3 }]);
  expect(readFileSync(join(ctx.directory, '0.seg'), 'utf8')).toBe('bye');
});

test('it rejects an append whose new segment would reach the disk reserve', async () => {
  const ctx = await setupTest();

  const full = new ImpdError('DISK_FULL', { message: 'full' });

  const room = buildStubRoomCheck({ passes: 1, error: full });

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 10,
      maxBytes: 20,
      requireRoom: room.requireRoom,
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('0123456789'));

  await expect(log.append(new TextEncoder().encode('more'))).rejects.toBe(full);
});

test('it records the stop and keeps the written segments when the log stops for a full disk', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 10,
      maxBytes: 20,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('0123456789'));
  await log.stop('disk_full');

  expect(readGenerationMeta(ctx.directory)).toStrictEqual({
    version: 1,
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    startedAt: 1000,
    origin: 0,
    segments: [{ start: 0, length: 10 }],
    state: 'live',
    stopped: 'disk_full',
  });
});

test('it removes the oldest segment and its file', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 4,
      maxBytes: 100,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('aaaabbbb'));

  const isRemoved = await log.removeOldestSegment();

  expect(isRemoved).toBe(true);
  expect(readGenerationMeta(ctx.directory)?.segments).toStrictEqual([{ start: 4, length: 4 }]);
  expect(existsSync(join(ctx.directory, '0.seg'))).toBe(false);
});

test('it keeps the last segment when asked to remove the oldest', async () => {
  const ctx = await setupTest();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 4,
      maxBytes: 100,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('aaaa'));

  const isRemoved = await log.removeOldestSegment();

  expect(isRemoved).toBe(false);
  expect(log.readMeta().segments).toStrictEqual([{ start: 0, length: 4 }]);
});

test('it starts a commit one second after an append', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
      startTimer: timers.schedule,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('abc'));

  expect(timers.countPending()).toBe(1);
  expect(readNextDelayMs(timers)).toBe(1000);
  expect(readGenerationMeta(ctx.directory)?.segments).toStrictEqual([]);
});

test('it writes the appended bytes into the meta when the commit timer fires', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
      startTimer: timers.schedule,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('abc'));

  fireNextTimer(timers);

  await waitFor(() => {
    expect(readGenerationMeta(ctx.directory)?.segments).toStrictEqual([{ start: 0, length: 3 }]);
  });
});

test('it cancels the pending commit when the log is abandoned', async () => {
  const ctx = await setupTest();

  const timers = createFakeClock();

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => 1000,
      startTimer: timers.schedule,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('abc'));

  log.abandon();

  expect(readNextDelayMs(timers)).toBeNull();
});

test('it rejects an append whose segment opened while the log was abandoned', async () => {
  const ctx = await setupTest();

  const room = Promise.withResolvers<undefined>();
  const requireRoom = mock(() => room.promise);

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom,
      now: () => 1000,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  const appending = log.append(new TextEncoder().encode('abc'));

  await waitFor(() => {
    expect(requireRoom).toHaveBeenCalledOnce();
  });

  log.abandon();
  room.resolve(undefined);

  await expect(appending).rejects.toThrowWithMessage(Error, 'session log: abandoned');
});

test('it ends the log on disk with every byte when a finish that failed runs again', async () => {
  const ctx = await setupTest();

  const clock = { now: 1000 };

  const log = await createGenerationLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      requireRoom: () => Promise.resolve(),
      now: () => clock.now,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('counted'));
  await log.commit();
  await log.append(new TextEncoder().encode('+more'));

  const blocker = join(ctx.directory, 'meta.json.new');

  // a folder where the meta's next copy goes fails the write of the meta
  mkdirSync(blocker);

  await Promise.allSettled([log.finish({ end: 12, exitCode: 0 })]);

  rmdirSync(blocker);

  clock.now = 2000;

  await log.finish({});

  expect(readGenerationMeta(ctx.directory)).toStrictEqual({
    version: 1,
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    startedAt: 1000,
    origin: 0,
    segments: [{ start: 0, length: 12 }],
    state: 'ended',
    endedAt: 1000,
    end: 12,
    exitCode: 0,
  });
});
