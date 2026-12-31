import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGenerationMeta } from '../../../drivers/session-logs/create-generation-log';
import { buildStubGenerationLogGate } from './build-stub-generation-log-gate';

async function setupTest() {
  const root = await mkdtemp(join(tmpdir(), 'imp-log-gate-'));

  onTestFinished(() => rm(root, { recursive: true, force: true }));

  return { directory: join(root, 'a'.repeat(32)) };
}

test('it holds the chosen making of a log until the test releases it', async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'create', call: 1 });

  const making = gate.createLog(
    {
      directory: ctx.directory,
      segmentBytes: 10,
      maxBytes: 20,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => 1000,
    },
    { session: 'main', executionGeneration: 'a'.repeat(32), bootId: '' },
  );

  await gate.reached;

  const whileHeld = Bun.peek.status(making);

  gate.release();

  const log = await making;

  onTestFinished(() => {
    log.abandon();
  });

  expect(whileHeld).toBe('pending');
  expect(readGenerationMeta(ctx.directory)?.executionGeneration).toBe('a'.repeat(32));
});

test('it lets the calls before the held one through and holds the chosen append', async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'append', call: 2 });

  const log = await gate.createLog(
    {
      directory: ctx.directory,
      segmentBytes: 100,
      maxBytes: 200,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => 1000,
    },
    { session: 'main', executionGeneration: 'a'.repeat(32), bootId: '' },
  );

  onTestFinished(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('first'));

  const appending = log.append(new TextEncoder().encode('+second'));

  await gate.reached;

  const whileHeld = Bun.peek.status(appending);

  gate.release();

  await appending;

  const text = await readFile(join(ctx.directory, '0.seg'), 'utf8');

  expect(whileHeld).toBe('pending');
  expect(text).toBe('first+second');
});

test('it holds the chosen removal of a segment until the test releases it', async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'removeOldestSegment', call: 1 });

  const log = await gate.createLog(
    {
      directory: ctx.directory,
      segmentBytes: 4,
      maxBytes: 100,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => 1000,
    },
    { session: 'main', executionGeneration: 'a'.repeat(32), bootId: '' },
  );

  onTestFinished(() => {
    log.abandon();
  });

  await log.append(new TextEncoder().encode('aaaabbbb'));

  const removing = log.removeOldestSegment();

  await gate.reached;

  const whileHeld = Bun.peek.status(removing);

  gate.release();

  const isRemoved = await removing;

  expect(whileHeld).toBe('pending');
  expect(isRemoved).toBe(true);
  expect(log.readMeta().segments).toStrictEqual([{ start: 4, length: 4 }]);
});

test('it holds the chosen close of a log until the test releases it', async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'finish', call: 1 });

  const log = await gate.createLog(
    {
      directory: ctx.directory,
      segmentBytes: 10,
      maxBytes: 20,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => 1000,
    },
    { session: 'main', executionGeneration: 'a'.repeat(32), bootId: '' },
  );

  const closing = log.finish({});

  await gate.reached;

  const stateWhileHeld = readGenerationMeta(ctx.directory)?.state;

  gate.release();

  await closing;

  expect(stateWhileHeld).toBe('live');
  expect(readGenerationMeta(ctx.directory)?.state).toBe('ended');
});
