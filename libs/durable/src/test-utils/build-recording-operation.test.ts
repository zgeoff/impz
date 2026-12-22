import { expect, test } from 'bun:test';
import { ignoreRejection } from '@zgeoff/std';
import { readEventsAfter } from '../events/read-events-after';
import { buildRecordingOperation } from './build-recording-operation';
import type { ResolveCall } from './build-recording-operation';
import { buildRecordingStep } from './build-recording-step';
import { createTestDurableDatabase } from './create-test-durable-database';

async function setupTest() {
  const database = await createTestDurableDatabase();

  const controller = new AbortController();

  const undoRecords: unknown[] = [];

  return {
    db: database.db,
    readEvents: () => readEventsAfter(database.db, { after: 0, limit: 10 }),
    controller,
    undoRecords,
    step: {
      operationId: 'op-1',
      targetId: 'shelf-1',
      params: { label: 'oak' },
      signal: controller.signal,
      undoRecord: null,
      writeUndo: (record: unknown) => {
        undoRecords.push(record);

        return Promise.resolve();
      },
    },
  };
}

test('it records the step’s name after its effect', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' })],
    effects,
  );

  await operation.steps[0]?.run(ctx.step);

  expect(effects).toStrictEqual(['measure']);
});

test('it returns the step’s result', async () => {
  const ctx = await setupTest();

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure', result: { widthCm: 80 } })],
    [],
  );

  const output = await operation.steps[0]?.run(ctx.step);

  expect(output).toStrictEqual({ result: { widthCm: 80 } });
});

test('it writes the undo record before the effect', async () => {
  const ctx = await setupTest();

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', writesUndo: true, run: 'fail' })],
    [],
  );

  await operation.steps[0]?.run(ctx.step).catch(() => {});

  expect(ctx.undoRecords).toStrictEqual([{ step: 'cut', label: 'oak' }]);
});

test('it throws from a failing step without recording an effect', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'fail' })],
    effects,
  );

  const run = operation.steps[0]?.run(ctx.step);

  await run?.catch(() => {});

  await expect(run).rejects.toThrowWithMessage(Error, /cut failed/u);

  expect(effects).toStrictEqual([]);
});

test('it ends a waiting step with an error once the signal aborts', async () => {
  const ctx = await setupTest();

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'wait-for-cancel' })],
    [],
  );

  const run = operation.steps[0]?.run(ctx.step);

  ctx.controller.abort();

  await expect(run).rejects.toThrowWithMessage(Error, /cut saw the cancel/u);
});

test('it records the effect of a hung step, which never returns', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'hang' })],
    effects,
  );

  ignoreRejection(operation.steps[0]?.run(ctx.step), 'a step that hangs never settles');

  expect(effects).toStrictEqual(['cut']);
});

test('it records an undo as undo and the step’s name', async () => {
  const effects: string[] = [];

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', undo: 'succeed' })],
    effects,
  );

  await operation.steps[0]?.undo?.({
    operationId: 'op-1',
    targetId: null,
    params: { label: 'oak' },
    signal: new AbortController().signal,
    undoRecord: null,
  });

  expect(effects).toStrictEqual(['undo cut']);
});

test('it records the effect of a hung undo, which never returns', () => {
  const effects: string[] = [];

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', undo: 'hang' })],
    effects,
  );

  ignoreRejection(
    operation.steps[0]?.undo?.({
      operationId: 'op-1',
      targetId: null,
      params: { label: 'oak' },
      signal: new AbortController().signal,
      undoRecord: null,
    }),
    'a step that hangs never settles',
  );

  expect(effects).toStrictEqual(['undo cut']);
});

test('it throws from a failing undo', async () => {
  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', undo: 'fail' })],
    [],
  );

  const undo = operation.steps[0]?.undo?.({
    operationId: 'op-1',
    targetId: null,
    params: { label: 'oak' },
    signal: new AbortController().signal,
    undoRecord: null,
  });

  await expect(undo).rejects.toThrowWithMessage(Error, /the undo of cut failed/u);
});

test('it refuses params without a label', () => {
  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' })],
    [],
  );

  expect(() => operation.parseParams({ width: 2 })).toThrowWithMessage(Error, /have no label/u);
});

test.each([
  { writeFails: false, status: 'fulfilled' },
  { writeFails: true, status: 'rejected' },
])(
  'it appends the step’s event from a write with writeFails $writeFails, which ends $status',
  async (row) => {
    const ctx = await setupTest();

    const operation = buildRecordingOperation(
      'shelf.build',
      [buildRecordingStep({ name: 'cut', writesEvent: 'shelf.cut', writeFails: row.writeFails })],
      [],
    );

    const output = await operation.steps[0]?.run(ctx.step);
    const settled = await Promise.allSettled([output?.write?.(ctx.db)]);
    const events = await ctx.readEvents();

    expect({ status: settled[0]?.status, events }).toStrictEqual({
      status: row.status,
      events: { kind: 'events', events: [expect.objectContaining({ kind: 'shelf.cut' })] },
    });
  },
);

test('it records the context its resolve gets and answers as the step says', async () => {
  const resolveCalls: ResolveCall[] = [];

  const operation = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', onRestart: 'unknown', resolve: 'rerun' })],
    [],
    resolveCalls,
  );

  const answer = await operation.steps[0]?.resolve?.({
    operationId: 'op-1',
    targetId: 'shelf-1',
    params: { label: 'oak' },
    undoRecord: { step: 'cut' },
  });

  expect({ answer, resolveCalls }).toStrictEqual({
    answer: 'rerun',
    resolveCalls: [
      {
        step: 'cut',
        operationId: 'op-1',
        targetId: 'shelf-1',
        params: { label: 'oak' },
        undoRecord: { step: 'cut' },
      },
    ],
  });
});
