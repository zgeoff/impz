import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { waitFor } from '@zgeoff/testing';
import { sql } from 'kysely';
import type { Transaction } from 'kysely';
import type { DurableQueries, DurableTables } from '../durable-tables';
import { appendEvent } from '../events/append-event';
import { readEventsAfter } from '../events/read-events-after';
import {
  buildRecordingOperation,
  parseRecordingParams,
} from '../test-utils/build-recording-operation';
import type { RecordingParams } from '../test-utils/build-recording-operation';
import { buildRecordingStep } from '../test-utils/build-recording-step';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { createChangeSignal } from './create-change-signal';
import { createOperationRunner } from './create-operation-runner';
import { defineOperation } from './define-operation';
import type { OperationDefinition } from './define-operation';
import { queueOperation } from './queue-operation';
import { readOpenOperations } from './read-open-operations';
import { readOperation } from './read-operation';
import { waitForChange } from './wait-for-change';
import { writeCancelRequest } from './write-cancel-request';

async function setupTest() {
  const database = await createTestDurableDatabase();

  const changes = createChangeSignal();
  const pauses: number[] = [];
  const warnings: string[] = [];

  const withTransaction = <T>(run: (trx: Transaction<DurableTables>) => Promise<T>): Promise<T> =>
    database.db.transaction().execute(run);

  return {
    db: database.db,
    changes,
    warnings,
    pauses,
    createRunner: (
      definitions: readonly OperationDefinition<RecordingParams>[],
      stopping?: AbortSignal,
    ) =>
      createOperationRunner({
        stopping,
        ids: buildTimeSortedIds(),
        withTransaction,
        pause: (delayMs) => {
          pauses.push(delayMs);

          return Promise.resolve();
        },
        definitions,
        changes,
        now: () => 1_800_000_000_000,
        log: {
          warning: (message) => {
            warnings.push(message);
          },
        },
      }),

    // Each transaction waits its turn at a gate, as a database with one connection makes it wait.
    // Closing the gate returns the function that opens it.
    createGatedRunner: (definitions: readonly OperationDefinition<RecordingParams>[]) => {
      const gate = { turn: Promise.resolve() };

      const runner = createOperationRunner({
        pause: () => Promise.resolve(),
        ids: buildTimeSortedIds(),
        withTransaction: async <T>(
          run: (trx: Transaction<DurableTables>) => Promise<T>,
        ): Promise<T> => {
          await gate.turn;

          return database.db.transaction().execute(run);
        },
        definitions,
        changes,
        now: () => 1_800_000_000_000,
        log: {
          warning: (message) => {
            warnings.push(message);
          },
        },
      });

      const closeGate = (): (() => void) => {
        const opened = Promise.withResolvers<void>();

        gate.turn = opened.promise;

        return () => {
          opened.resolve();
        };
      };

      return { runner, closeGate };
    },

    // counts the transactions that write, split by whether they committed or rolled back, and
    // lists the operation and step states each write commit left behind
    createCountingRunner: (definitions: readonly OperationDefinition<RecordingParams>[]) => {
      const commits: { committed: number; rolledBack: number; states: string[] } = {
        committed: 0,
        rolledBack: 0,
        states: [],
      };

      const runner = createOperationRunner({
        pause: () => Promise.resolve(),
        ids: buildTimeSortedIds(),
        withTransaction: <T>(run: (trx: Transaction<DurableTables>) => Promise<T>): Promise<T> =>
          database.db.transaction().execute(async (trx) => {
            const before = await sql`select total_changes() as changes`.execute(trx);

            try {
              const result = await run(trx);
              const after = await sql`select total_changes() as changes`.execute(trx);

              if (JSON.stringify(after.rows) !== JSON.stringify(before.rows)) {
                commits.committed += 1;

                const row = await trx.selectFrom('operations').select('id').executeTakeFirst();

                const operation = row === undefined ? null : await readOperation(trx, row.id);

                commits.states.push(
                  `${operation?.state}: ${operation?.steps.map((step) => step.state).join(', ')}`,
                );
              }

              return result;
            } catch (error) {
              commits.rolledBack += 1;
              throw error;
            }
          }),
        definitions,
        changes,
        now: () => 1_800_000_000_000,
        log: { warning: () => {} },
      });

      return { runner, commits };
    },
    readOperation: (id: string) => readOperation(database.db, id),
    readEvents: () => readEventsAfter(database.db, { after: 0, limit: 50 }),
  };
}

test('it runs each step in order and ends the operation succeeded', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure' }),
      buildRecordingStep({ name: 'cut' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: 'shelf-1',
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  expect(effects).toStrictEqual(['measure', 'cut', 'assemble']);
});

test('it records the ended operation with each step and its times', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut' })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: 'shelf-1',
    parentId: 'op-parent',
    retryKey: 'key-1',
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect(operation).toStrictEqual({
    id: started.operationId,
    kind: 'shelf.build',
    targetId: 'shelf-1',
    parentId: 'op-parent',
    principal: 'owner',
    retryKey: 'key-1',
    params: { label: 'oak' },
    state: 'succeeded',
    currentStep: null,
    finalStep: null,
    result: null,
    error: null,
    ending: null,
    cancelRequested: false,
    revision: expect.any(Number),
    createdAt: 1_800_000_000_000,
    startedAt: 1_800_000_000_000,
    endedAt: 1_800_000_000_000,
    steps: [
      {
        position: 0,
        name: 'measure',
        state: 'succeeded',
        startedAt: 1_800_000_000_000,
        endedAt: 1_800_000_000_000,
        error: null,
        hasUndoRecord: false,
        undoRecord: null,
        undoneAt: null,
      },
      {
        position: 1,
        name: 'cut',
        state: 'succeeded',
        startedAt: 1_800_000_000_000,
        endedAt: 1_800_000_000_000,
        error: null,
        hasUndoRecord: false,
        undoRecord: null,
        undoneAt: null,
      },
    ],
  });
});

test('it gives the operation a UUIDv7 ID', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  expect(started.operationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
});

test('it writes an event for each change of the operation, in order', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: 'shelf-1',
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const events = await ctx.readEvents();

  expect(events).toStrictEqual({
    kind: 'events',
    events: [
      {
        seq: expect.any(Number),
        at: 1_800_000_000_000,
        kind: 'operation.queued',
        targetId: 'shelf-1',
        operationId: started.operationId,
        payload: { kind: 'shelf.build' },
      },
      {
        seq: expect.any(Number),
        at: 1_800_000_000_000,
        kind: 'operation.started',
        targetId: 'shelf-1',
        operationId: started.operationId,
        payload: { kind: 'shelf.build', state: 'running', step: null, error: null },
      },
      {
        seq: expect.any(Number),
        at: 1_800_000_000_000,
        kind: 'operation.step',
        targetId: 'shelf-1',
        operationId: started.operationId,
        payload: { kind: 'shelf.build', state: 'running', step: 'cut', error: null },
      },
      {
        seq: expect.any(Number),
        at: 1_800_000_000_000,
        kind: 'operation.step',
        targetId: 'shelf-1',
        operationId: started.operationId,
        payload: { kind: 'shelf.build', state: 'succeeded', step: 'cut', error: null },
      },
      {
        seq: expect.any(Number),
        at: 1_800_000_000_000,
        kind: 'operation.ended',
        targetId: 'shelf-1',
        operationId: started.operationId,
        payload: { kind: 'shelf.build', state: 'succeeded', step: null, error: null },
      },
    ],
  });
});

test('it commits a step’s write with the step’s success', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', writesEvent: 'shelf.cut' })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const events = await ctx.readEvents();

  expect(events).toStrictEqual({
    kind: 'events',
    events: [
      expect.objectContaining({ kind: 'operation.queued' }),
      expect.objectContaining({ kind: 'operation.started' }),
      expect.objectContaining({ kind: 'operation.step' }),
      expect.objectContaining({ kind: 'shelf.cut' }),
      expect.objectContaining({ kind: 'operation.step' }),
      expect.objectContaining({ kind: 'operation.ended' }),
    ],
  });
});

test('it saves the result a step returns', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure', result: { widthCm: 80 } })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect(operation?.result).toStrictEqual({ widthCm: 80 });
});

test('it undoes the steps that succeeded, last first, and ends failed when a step fails', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', undo: 'succeed' }),
      buildRecordingStep({ name: 'assemble', run: 'fail' }),
    ],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  expect(effects).toStrictEqual(['measure', 'cut', 'undo cut', 'undo measure']);
});

test('it ends the operation failed with the failed step’s error', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut', run: 'fail' })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'failed',
      currentStep: 'cut',
      error: { code: 'step_failed', message: 'cut failed' },
    }),
  );
});

test('it undoes a failed step that wrote an undo record', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'fail', writesUndo: true, undo: 'succeed' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  expect(effects).toStrictEqual(['undo cut']);
});

test('it rolls back a step’s write and fails the step when the write throws', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', writesEvent: 'shelf.cut', writeFails: true })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const events = await ctx.readEvents();
  const operation = await ctx.readOperation(started.operationId);

  expect({ events, steps: operation?.steps }).toStrictEqual({
    events: {
      kind: 'events',
      events: [
        expect.objectContaining({ kind: 'operation.queued' }),
        expect.objectContaining({ kind: 'operation.started' }),
        expect.objectContaining({
          kind: 'operation.step',
          payload: expect.objectContaining({ state: 'running' }),
        }),
        expect.objectContaining({
          kind: 'operation.step',
          payload: expect.objectContaining({ state: 'failed' }),
        }),
        expect.objectContaining({ kind: 'operation.ended' }),
      ],
    },
    steps: [expect.objectContaining({ name: 'cut', state: 'failed' })],
  });
});

test('it undoes a step whose effect ran when the step’s success commit fails', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({
        name: 'cut',
        writesEvent: 'shelf.cut',
        writeFails: true,
        undo: 'succeed',
      }),
    ],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  expect(effects).toStrictEqual(['cut', 'undo cut']);
});

test('it skips the undo of a failed step that wrote no undo record', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'fail', undo: 'succeed' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  expect(effects).toStrictEqual([]);
});

test('it leaves the operation open with its undos unfinished when an undo throws', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', undo: 'fail' }),
      buildRecordingStep({ name: 'assemble', run: 'fail' }),
    ],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect({
    effects,
    warnings: ctx.warnings,
    pauses: ctx.pauses,
    parked: runner.readParked(started.operationId),
    state: operation?.state,
    ending: operation?.ending,
    undone: operation?.steps.map((step) => step.undoneAt),
  }).toStrictEqual({
    effects: ['measure', 'cut'],
    warnings: ['operation {operationId} of kind {kind} on {targetId} at {step} parked: {why}'],
    pauses: [1000, 1000],
    parked: { why: 'cut: the undo of cut failed' },
    state: 'running',
    ending: 'failed',
    undone: [null, null, null],
  });
});

test('it retries the unfinished undos when it recovers an operation an undo left open', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const jammed = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', undo: 'fail' }),
      buildRecordingStep({ name: 'assemble', run: 'fail' }),
    ],
    [],
  );

  const fixed = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', undo: 'succeed' }),
      buildRecordingStep({ name: 'assemble', run: 'fail' }),
    ],
    effects,
  );

  const before = ctx.createRunner([jammed]);

  const started = await before.start(jammed, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await before.run(started.operationId);
  await ctx.createRunner([fixed]).recover();

  const operation = await ctx.readOperation(started.operationId);

  expect({ effects, state: operation?.state }).toStrictEqual({
    effects: ['undo cut', 'undo measure'],
    state: 'failed',
  });
});

test('it undoes the steps that ran and ends cancelled when cancelled during a step', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', run: 'wait-for-cancel' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitForChange(ctx.changes, {
    read: () => ctx.readOperation(started.operationId),
    isChanged: (operation) => operation?.currentStep === 'cut',
    signal: AbortSignal.timeout(4000),
  });

  await runner.cancel(started.operationId);
  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect(effects).toStrictEqual(['measure', 'undo measure']);
  expect(operation?.state).toBe('cancelled');
});

test('it gives an undo the signal of its run, aborted by a cancel', async () => {
  const ctx = await setupTest();

  const seen: { isAborted: boolean | null } = { isAborted: null };

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      measure: {
        onRestart: 'rerun',
        run: () => Promise.resolve(undefined),
        undo: (undoCtx) => {
          seen.isAborted = undoCtx.signal.aborted;

          return Promise.resolve();
        },
      },
      cut: {
        onRestart: 'rerun',
        run: (stepCtx) =>
          new Promise<undefined>((_resolve, reject) => {
            stepCtx.signal.addEventListener('abort', () => {
              reject(new Error('cancelled'));
            });
          }),
      },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitForChange(ctx.changes, {
    read: () => ctx.readOperation(started.operationId),
    isChanged: (operation) => operation?.currentStep === 'cut',
    signal: AbortSignal.timeout(4000),
  });

  await runner.cancel(started.operationId);

  await waitFor(() => {
    expect(seen.isAborted).not.toBeNull();
  });

  expect(seen.isAborted).toBeTrue();
});

test('it ends a queued operation cancelled without running a step', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await runner.cancel(queued.operationId);
  await runner.run(queued.operationId);

  const operation = await ctx.readOperation(queued.operationId);

  expect(effects).toStrictEqual([]);
  expect(operation?.state).toBe('cancelled');
});

test('it leaves an operation as it is when the check of a cancel answers false', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await runner.cancel(queued.operationId, () => Promise.resolve(false));
  await runner.run(queued.operationId);

  const operation = await ctx.readOperation(queued.operationId);

  expect(effects).toStrictEqual(['cut']);
  expect([operation?.state, operation?.cancelRequested]).toStrictEqual(['succeeded', false]);
});

test('it undoes what a queued operation claimed when it is cancelled before its first step', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', undo: 'succeed' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        undoRecord: { claim: 'shelf-1' },
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await runner.cancel(queued.operationId);
  await runner.run(queued.operationId);

  const operation = await ctx.readOperation(queued.operationId);

  expect(effects).toStrictEqual(['undo cut']);
  expect(operation?.state).toBe('cancelled');
});

test('it returns the existing operation for a retry key with the same params', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const runner = ctx.createRunner([shelf]);

  const first = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: 'key-1',
  });

  const second = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: 'key-1',
  });

  expect(second).toStrictEqual({ kind: 'existing', operationId: first.operationId });
});

test('it refuses a retry key with other params as a conflict', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const runner = ctx.createRunner([shelf]);

  const first = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: 'key-1',
  });

  const second = await runner.start(shelf, {
    params: { label: 'pine' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: 'key-1',
  });

  expect(second).toStrictEqual({ kind: 'conflict', operationId: first.operationId });
});

test('it parks an operation of a kind the runner doesn’t define', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const paint = buildRecordingOperation('shelf.paint', [buildRecordingStep({ name: 'coat' })], []);
  const runner = ctx.createRunner([shelf]);

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      paint,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await runner.run(queued.operationId);

  const operation = await ctx.readOperation(queued.operationId);

  expect(runner.readParked(queued.operationId)).toStrictEqual({
    why: 'no operation of kind shelf.paint is defined',
  });

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'queued',
      error: null,
    }),
  );
});

test('it runs an operation once when two callers run it at the same time', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await Promise.all([runner.run(queued.operationId), runner.run(queued.operationId)]);

  expect(effects).toStrictEqual(['cut']);
});

test('it commits a start write with the step’s move to running', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', start: 'write' })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: 'shelf-1',
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const events = await ctx.readEvents();

  const kinds = events.kind === 'events' ? events.events.map((event) => event.kind) : [];

  expect(kinds).toStrictEqual([
    'operation.queued',
    'operation.started',
    'operation.step',
    'start.cut',
    'operation.step',
    'operation.ended',
  ]);
});

test('it leaves the step queued and fails the operation when a start write throws', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', start: 'write-fails' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const events = await ctx.readEvents();
  const operation = await ctx.readOperation(started.operationId);

  expect({
    effects,
    state: operation?.state,
    error: operation?.error,
    step: operation?.steps[0]?.state,
    wrote: events.kind === 'events' && events.events.some((event) => event.kind === 'start.cut'),
  }).toStrictEqual({
    effects: ['start cut'],
    state: 'failed',
    error: { code: 'step_failed', message: 'the start write of cut failed' },
    step: 'queued',
    wrote: false,
  });
});

test('it leaves the step queued and fails the operation when a start throws', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', start: 'throw' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect({ effects, state: operation?.state, step: operation?.steps[0]?.state }).toStrictEqual({
    effects: ['start cut'],
    state: 'failed',
    step: 'queued',
  });
});

test('it leaves the step queued and retries it when the transaction that starts the operation and its first step hits a busy database', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];
  const fault = { armed: false };

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: {
      cut: {
        onRestart: 'rerun',
        start: () => {
          effects.push('start');

          fault.armed = effects.length === 1;

          return Promise.resolve(undefined);
        },
        run: () => {
          effects.push('cut');

          return Promise.resolve(undefined);
        },
      },
    },
  });

  const runner = createOperationRunner({
    pause: () => Promise.resolve(),
    ids: buildTimeSortedIds(),
    withTransaction: <T>(run: (trx: Transaction<DurableTables>) => Promise<T>): Promise<T> => {
      if (fault.armed) {
        fault.armed = false;

        return Promise.reject(new Error('SQLITE_BUSY: database is locked'));
      }

      return ctx.db.transaction().execute(run);
    },
    definitions: [shelf],
    changes: ctx.changes,
    now: () => 1_800_000_000_000,
    log: { warning: () => {} },
  });

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await expect(runner.run(started.operationId)).toReject();

  const stalled = await ctx.readOperation(started.operationId);

  await runner.run(started.operationId);

  const finished = await ctx.readOperation(started.operationId);

  expect({
    stalled: [stalled?.state, stalled?.steps[0]?.state],
    finished: [finished?.state, finished?.steps[0]?.state],
    effects,
  }).toStrictEqual({
    stalled: ['queued', 'queued'],
    finished: ['succeeded', 'succeeded'],
    effects: ['start', 'start', 'cut'],
  });
});

test('it commits no start write and runs no effect when the operation is cancelled during a start', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];
  const gate = Promise.withResolvers<void>();

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: {
      cut: {
        onRestart: 'rerun',
        start: async () => {
          effects.push('start');

          await gate.promise;

          return async (trx) => {
            await appendEvent(trx, {
              at: 0,
              kind: 'start.cut',
              targetId: null,
              operationId: null,
              payload: null,
            });
          };
        },
        run: () => {
          effects.push('cut');

          return Promise.resolve(undefined);
        },
      },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toStrictEqual(['start']);
  });

  await runner.cancel(started.operationId);

  gate.resolve();

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);
  const events = await ctx.readEvents();

  expect({
    effects,
    state: operation?.state,
    step: operation?.steps[0]?.state,
    wrote: events.kind === 'events' && events.events.some((event) => event.kind === 'start.cut'),
  }).toStrictEqual({ effects: ['start'], state: 'cancelled', step: 'queued', wrote: false });
});

test('it makes 8 write commits for a four-step operation with two undo records', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', writesUndo: true }),
      buildRecordingStep({ name: 'cut' }),
      buildRecordingStep({ name: 'sand', writesUndo: true }),
      buildRecordingStep({ name: 'varnish' }),
    ],
    [],
  );

  const counted = ctx.createCountingRunner([shelf]);
  const runner = counted.runner;

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect({
    committed: counted.commits.committed,
    rolledBack: counted.commits.rolledBack,
    state: operation?.state,
  }).toStrictEqual({ committed: 8, rolledBack: 0, state: 'succeeded' });
});

test('it ends one step and starts the next in one commit', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut' })],
    [],
  );

  const counted = ctx.createCountingRunner([shelf]);

  const started = await counted.runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await counted.runner.run(started.operationId);

  expect(counted.commits.states).toStrictEqual([
    'queued: queued, queued',
    'running: running, queued',
    'running: succeeded, running',
    'succeeded: succeeded, succeeded',
  ]);
});

test('it commits the finished step alone and fails the operation when the next start throws', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut', start: 'throw' })],
    [],
  );

  const counted = ctx.createCountingRunner([shelf]);
  const runner = counted.runner;

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  // the queueing, the operation and first step start, the first step end, the failure and the end
  expect({
    commits: counted.commits,
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
    error: operation?.error?.code,
  }).toStrictEqual({
    commits: {
      committed: 5,
      rolledBack: 0,
      states: [
        'queued: queued, queued',
        'running: running, queued',
        'running: succeeded, queued',
        'running: succeeded, queued',
        'failed: succeeded, queued',
      ],
    },
    state: 'failed',
    steps: ['succeeded', 'queued'],
    error: 'step_failed',
  });
});

test('it rolls the merged commit back and commits the finished step alone when the next start write throws', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure' }),
      buildRecordingStep({ name: 'cut', start: 'write-fails' }),
    ],
    [],
  );

  const counted = ctx.createCountingRunner([shelf]);
  const runner = counted.runner;

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  // the queueing, the operation and first step start, the first step end alone, the failure and the end
  expect({
    commits: counted.commits,
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
  }).toStrictEqual({
    commits: {
      committed: 5,
      rolledBack: 1,
      states: [
        'queued: queued, queued',
        'running: running, queued',
        'running: succeeded, queued',
        'running: succeeded, queued',
        'failed: succeeded, queued',
      ],
    },
    state: 'failed',
    steps: ['succeeded', 'queued'],
  });
});

test('it keeps the finished step succeeded and retries the next start when a database error stops it', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut' })],
    [],
  );

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await sql`
    create trigger reject_second_step_start before update on operation_steps
    when new.position = 1 and new.state = 'running'
    begin select raise(abort, 'the database refused the start'); end
  `.execute(ctx.db);

  await expect(runner.run(started.operationId)).toReject();

  const stalled = await ctx.readOperation(started.operationId);

  await sql`drop trigger reject_second_step_start`.execute(ctx.db);
  await runner.run(started.operationId);

  const finished = await ctx.readOperation(started.operationId);

  expect({
    stalled: [stalled?.state, stalled?.steps.map((step) => step.state)],
    finished: [finished?.state, finished?.steps.map((step) => step.state)],
  }).toStrictEqual({
    stalled: ['running', ['succeeded', 'queued']],
    finished: ['succeeded', ['succeeded', 'succeeded']],
  });
});

test('it starts the next step after the finished step’s result is committed', async () => {
  const ctx = await setupTest();

  const seen: unknown[] = [];

  const shelf = defineOperation<RecordingParams>({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      measure: { onRestart: 'rerun', run: () => Promise.resolve({ result: { length: 12 } }) },
      cut: {
        onRestart: 'rerun',
        start: async (start) => {
          const operation = await readOperation(ctx.db, start.operationId);

          seen.push(operation?.result);

          return () => Promise.resolve();
        },
        run: () => Promise.resolve(undefined),
      },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  expect(seen).toStrictEqual([{ length: 12 }]);
});

test('it calls no start when a cancel was recorded during the previous step', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = defineOperation<RecordingParams>({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      measure: {
        onRestart: 'rerun',
        run: async (step) => {
          await writeCancelRequest(ctx.db, step.operationId);

          return {};
        },
      },
      cut: {
        onRestart: 'rerun',
        start: () => {
          effects.push('start cut');

          return Promise.resolve(undefined);
        },
        run: () => Promise.resolve(undefined),
      },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect({
    effects,
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
  }).toStrictEqual({
    effects: [],
    state: 'cancelled',
    steps: ['succeeded', 'queued'],
  });
});

test('it parks work when the definition lost the first step the operation was queued with', async () => {
  const ctx = await setupTest();

  const queuedAs = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut' })],
    [],
  );

  const current = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', start: 'write' })],
    [],
  );

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      queuedAs,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  const runner = ctx.createRunner([current]);

  await runner.run(queued.operationId);

  expect(runner.readParked(queued.operationId)).toStrictEqual({
    why: 'the stored steps of shelf.build differ from its definition',
  });

  const operation = await ctx.readOperation(queued.operationId);
  const events = await ctx.readEvents();

  expect({
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
    wrote: events.kind === 'events' && events.events.some((event) => event.kind === 'start.cut'),
  }).toStrictEqual({ state: 'queued', steps: ['queued', 'queued'], wrote: false });
});

test('it parks work when the definition lost the second step the operation was queued with', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const queuedAs = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'cut' })],
    [],
  );

  const current = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'measure' }), buildRecordingStep({ name: 'sand' })],
    effects,
  );

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      queuedAs,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  const runner = ctx.createRunner([current]);

  await runner.run(queued.operationId);

  expect(runner.readParked(queued.operationId)).toStrictEqual({
    why: 'the stored steps of shelf.build differ from its definition',
  });

  const operation = await ctx.readOperation(queued.operationId);

  expect({
    effects,
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
  }).toStrictEqual({ effects: [], state: 'queued', steps: ['queued', 'queued'] });
});

test('it ends a run mid-step on stop and leaves the operation and its steps as they were', async () => {
  const ctx = await setupTest();

  const entered = Promise.withResolvers<void>();
  const undos: string[] = [];

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      measure: {
        onRestart: 'rerun',
        run: () => Promise.resolve(undefined),
        undo: () => {
          undos.push('measure');

          return Promise.resolve();
        },
      },
      cut: {
        onRestart: 'rerun',
        run: async (stepCtx) => {
          const aborted = once(stepCtx.signal, 'abort');

          entered.resolve();

          await aborted;

          throw new Error('the saw stopped');
        },
      },
      assemble: { onRestart: 'rerun', run: () => Promise.resolve(undefined) },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await entered.promise;

  await runner.stop();

  const operation = await ctx.readOperation(started.operationId);

  expect({
    undos,
    warnings: ctx.warnings,
    state: operation?.state,
    ending: operation?.ending,
    cancelRequested: operation?.cancelRequested,
    steps: operation?.steps.map((step) => [step.state, step.undoneAt]),
  }).toStrictEqual({
    undos: [],
    warnings: [],
    state: 'running',
    ending: null,
    cancelRequested: false,
    steps: [
      ['succeeded', null],
      ['running', null],
      ['queued', null],
    ],
  });
});

test.each([
  {
    name: 'a step throws',
    buildStep: (stop: () => boolean) => ({
      onRestart: 'rerun' as const,
      run: () => (stop() ? Promise.reject(new Error('cut')) : Promise.resolve(undefined)),
    }),
  },
  {
    name: 'the start of a step throws',
    buildStep: (stop: () => boolean) => ({
      onRestart: 'rerun' as const,
      start: () => (stop() ? Promise.reject(new Error('cut')) : Promise.resolve(undefined)),
      run: () => Promise.resolve(undefined),
    }),
  },
  {
    name: 'the write of a step throws',
    buildStep: (stop: () => boolean) => ({
      onRestart: 'rerun' as const,
      run: () =>
        Promise.resolve({
          write: () => (stop() ? Promise.reject(new Error('cut')) : Promise.resolve()),
        }),
    }),
  },
  {
    name: 'a final step throws',
    buildStep: (stop: () => boolean) => ({
      kind: 'final' as const,
      onRestart: 'rerun' as const,
      run: () =>
        stop() ? Promise.reject(new Error('cut')) : Promise.resolve({ kind: 'done' as const }),
    }),
  },
  {
    name: 'a final step answers that nothing changed',
    buildStep: (stop: () => boolean) => ({
      kind: 'final' as const,
      onRestart: 'rerun' as const,
      run: () =>
        stop()
          ? Promise.resolve({ kind: 'unchanged' as const, why: 'cut' })
          : Promise.resolve({ kind: 'done' as const }),
    }),
  },
  {
    name: 'a final step answers that it failed',
    buildStep: (stop: () => boolean) => ({
      kind: 'final' as const,
      onRestart: 'rerun' as const,
      run: () =>
        stop()
          ? Promise.resolve({
              kind: 'failed' as const,
              code: 'cut',
              why: 'cut',
              write: () => Promise.resolve(),
            })
          : Promise.resolve({ kind: 'done' as const }),
    }),
  },
])(
  'it leaves an operation open when $name while the program stops, and the next start ends it',
  async (row) => {
    const ctx = await setupTest();

    const undos: string[] = [];

    const program = new AbortController();

    // stops the program at the first call, and says whether this is that call
    const stop = () => {
      const isFirst = !program.signal.aborted;

      program.abort();

      return isFirst;
    };

    const shelf = defineOperation({
      kind: 'shelf.build',
      parseParams: parseRecordingParams,
      steps: {
        measure: {
          onRestart: 'rerun',
          run: () => Promise.resolve(undefined),
          undo: () => {
            undos.push('measure');

            return Promise.resolve();
          },
        },
        cut: row.buildStep(stop),
      },
    });

    const runner = ctx.createRunner([shelf], program.signal);

    const started = await runner.start(shelf, {
      params: { label: 'oak' },
      principal: 'owner',
      targetId: 'garage',
      parentId: null,
      retryKey: null,
    });

    await runner.run(started.operationId);

    const cut = await ctx.readOperation(started.operationId);

    const warnings = [...ctx.warnings];
    const next = ctx.createRunner([shelf]);

    await next.recover();
    await next.run(started.operationId);

    const ended = await ctx.readOperation(started.operationId);

    expect({
      undos,
      pauses: ctx.pauses,
      warnings,
      parked: runner.listParked(),
      cutTargets: ['garage', 'shed'].filter((id) => runner.isTargetCut(id)),
      cut: { state: cut?.state, ending: cut?.ending, error: cut?.error },
      ended: ended?.state,
    }).toStrictEqual({
      undos: [],
      pauses: [],
      warnings: [],
      parked: [],
      cutTargets: ['garage'],
      cut: { state: 'running', ending: null, error: null },
      ended: 'succeeded',
    });
  },
);

test('it goes on with an operation whose steps succeed while the program stops', async () => {
  const ctx = await setupTest();

  const program = new AbortController();

  const shelf = defineOperation<RecordingParams>({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      measure: {
        onRestart: 'rerun',
        run: () => {
          program.abort();

          return Promise.resolve(undefined);
        },
      },
      cut: { onRestart: 'rerun', run: () => Promise.resolve(undefined) },
    },
  });

  const runner = ctx.createRunner([shelf], program.signal);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: 'garage',
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect({
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
    isCut: runner.isTargetCut('garage'),
  }).toStrictEqual({ state: 'succeeded', steps: ['succeeded', 'succeeded'], isCut: false });
});

test('it leaves an undo that fails while the program stops open, and the next start ends it', async () => {
  const ctx = await setupTest();

  const program = new AbortController();

  const undos: { readonly isFirst: boolean }[] = [];

  const shelf = defineOperation<RecordingParams>({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      measure: {
        onRestart: 'rerun',
        run: () => Promise.resolve(undefined),
        undo: () => {
          const isFirst = !program.signal.aborted;

          undos.push({ isFirst });
          program.abort();

          return isFirst ? Promise.reject(new Error('cut')) : Promise.resolve();
        },
      },
      cut: { onRestart: 'rerun', run: () => Promise.reject(new Error('the saw broke')) },
    },
  });

  const runner = ctx.createRunner([shelf], program.signal);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const cut = await ctx.readOperation(started.operationId);

  const next = ctx.createRunner([shelf]);

  await next.recover();
  await next.run(started.operationId);

  const ended = await ctx.readOperation(started.operationId);

  expect({
    pauses: ctx.pauses,
    parked: runner.listParked(),
    cut: { state: cut?.state, ending: cut?.ending },
    ended: ended?.state,
    undos,
  }).toStrictEqual({
    pauses: [],
    parked: [],
    cut: { state: 'running', ending: 'failed' },
    ended: 'failed',
    undos: [{ isFirst: true }, { isFirst: false }],
  });
});

test.each([
  {
    detail: 'throws',
    finish: () => Promise.reject<undefined>(new Error('the drawer is not built')),
  },
  { detail: 'ends', finish: () => Promise.resolve(undefined) },
])('it parks no parent whose step $detail after the stop cut its child', async (row) => {
  const ctx = await setupTest();

  const program = new AbortController();

  const link: { runner?: ReturnType<typeof ctx.createRunner> } = {};

  const drawer = defineOperation({
    kind: 'drawer.build',
    parseParams: parseRecordingParams,
    steps: {
      cut: {
        onRestart: 'rerun',
        run: () => {
          program.abort();

          return Promise.reject(new Error('the program is stopping'));
        },
      },
    },
  });

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      fit: {
        onRestart: 'rerun',
        run: async (stepCtx) => {
          const child = await link.runner?.start(drawer, {
            params: { label: 'oak' },
            principal: 'owner',
            targetId: null,
            parentId: stepCtx.operationId,
            retryKey: null,
          });

          await link.runner?.run(child?.operationId ?? '');

          return row.finish();
        },
      },
    },
  });

  const runner = ctx.createRunner([shelf, drawer], program.signal);

  link.runner = runner;

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const open = await readOpenOperations(ctx.db);

  expect({
    open: open.map((operation) => [operation.kind, operation.ending]),
    parked: runner.listParked(),
    warnings: ctx.warnings,
  }).toStrictEqual({
    open: [
      ['shelf.build', null],
      ['drawer.build', null],
    ],
    parked: [],
    warnings: [],
  });
});

test('it ends the work of the stop itself when a step of it fails while the program stops', async () => {
  const ctx = await setupTest();

  const undos: string[] = [];

  const shelf = defineOperation({
    kind: 'shelf.close',
    isStopWork: true,
    parseParams: parseRecordingParams,
    steps: {
      measure: {
        onRestart: 'rerun',
        run: () => Promise.resolve(undefined),
        undo: () => {
          undos.push('measure');

          return Promise.resolve();
        },
      },
      cut: { onRestart: 'rerun', run: () => Promise.reject(new Error('the saw broke')) },
    },
  });

  const runner = ctx.createRunner([shelf], AbortSignal.abort());

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const operation = await ctx.readOperation(started.operationId);

  expect({ undos, state: operation?.state, message: operation?.error?.message }).toStrictEqual({
    undos: ['measure'],
    state: 'failed',
    message: 'the saw broke',
  });
});

test('it writes nothing for a step that succeeds after the stop', async () => {
  const ctx = await setupTest();

  const entered = Promise.withResolvers<void>();

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      cut: {
        onRestart: 'rerun',
        run: async (stepCtx) => {
          const aborted = once(stepCtx.signal, 'abort');

          entered.resolve();

          await aborted;

          return {};
        },
      },
      assemble: { onRestart: 'rerun', run: () => Promise.resolve(undefined) },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await entered.promise;

  await runner.stop();

  const operation = await ctx.readOperation(started.operationId);

  expect({
    warnings: ctx.warnings,
    state: operation?.state,
    steps: operation?.steps.map((step) => step.state),
  }).toStrictEqual({ warnings: [], state: 'running', steps: ['running', 'queued'] });
});

test('it writes nothing for a write that waits for its transaction until after the stop', async () => {
  const ctx = await setupTest();

  const opening = Promise.withResolvers<() => void>();

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      cut: {
        onRestart: 'rerun',
        run: async (stepCtx) => {
          opening.resolve(gated.closeGate());

          await stepCtx.writeUndo({ late: true });

          return {};
        },
      },
    },
  });

  const gated = ctx.createGatedRunner([shelf]);

  const started = await gated.runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  const open = await opening.promise;

  const stopping = gated.runner.stop();

  open();

  await stopping;

  const operation = await ctx.readOperation(started.operationId);

  expect({
    warnings: ctx.warnings,
    state: operation?.state,
    steps: operation?.steps.map((step) => [step.state, step.undoRecord]),
  }).toStrictEqual({ warnings: [], state: 'running', steps: [['running', null]] });
});

test('it runs no queued operation once stopped', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' })],
    effects,
  );

  const runner = ctx.createRunner([shelf]);

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await runner.stop();
  await runner.run(queued.operationId);

  const operation = await ctx.readOperation(queued.operationId);

  expect({ effects, warnings: ctx.warnings, state: operation?.state }).toStrictEqual({
    effects: [],
    warnings: [],
    state: 'queued',
  });
});

test('it queues no operation once stopped', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const runner = ctx.createRunner([shelf]);

  await runner.stop();

  await expect(
    runner.start(shelf, {
      params: { label: 'oak' },
      principal: 'owner',
      targetId: null,
      parentId: null,
      retryKey: null,
    }),
  ).rejects.toThrow('the operation runner stopped');
});

test('it resumes a stopped operation from the step it was on when the next runner recovers it', async () => {
  const ctx = await setupTest();

  const stopped = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure' }),
      buildRecordingStep({ name: 'cut', run: 'wait-for-cancel' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    [],
  );

  const first = ctx.createRunner([stopped]);

  const started = await first.start(stopped, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitForChange(ctx.changes, {
    read: () => ctx.readOperation(started.operationId),
    isChanged: (operation) => operation?.currentStep === 'cut',
    signal: AbortSignal.timeout(4000),
  });

  await first.stop();

  const effects: string[] = [];

  const resumed = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure' }),
      buildRecordingStep({ name: 'cut' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  await ctx.createRunner([resumed]).recover();

  const operation = await ctx.readOperation(started.operationId);

  expect({ effects, state: operation?.state }).toStrictEqual({
    effects: ['cut', 'assemble'],
    state: 'succeeded',
  });
});

test('it refuses a cancel once the final step has started', async () => {
  const ctx = await setupTest();

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const send = defineOperation({
    kind: 'parcel.send',
    parseParams: parseRecordingParams,
    steps: {
      dispatch: {
        kind: 'final',
        onRestart: 'rerun',
        run: async () => {
          entered.resolve();

          await release.promise;

          return { kind: 'done' };
        },
      },
    },
  });

  const runner = ctx.createRunner([send]);

  const started = await runner.start(send, {
    params: { label: 'glass' },
    principal: 'sender',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await entered.promise;

  const refusal = await runner.cancel(started.operationId);

  release.resolve();

  await runner.run(started.operationId);

  const stored = await ctx.readOperation(started.operationId);

  expect({ refusal, cancelled: stored?.cancelRequested, state: stored?.state }).toStrictEqual({
    refusal: 'TOO_LATE',
    cancelled: false,
    state: 'succeeded',
  });
});

test('it undoes when the cancel commits first even from another runner', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<undefined>();

  const send = defineOperation({
    kind: 'parcel.send',
    parseParams: parseRecordingParams,
    steps: {
      wrap: {
        onRestart: 'rerun',
        run: () => {
          effects.push('wrap');

          return Promise.resolve(undefined);
        },
        undo: () => {
          effects.push('unwrap');

          return Promise.resolve();
        },
      },
      dispatch: {
        kind: 'final',
        onRestart: 'rerun',
        start: () => {
          entered.resolve();

          return release.promise;
        },
        run: () => {
          effects.push('dispatch');

          return Promise.resolve({ kind: 'done' as const });
        },
      },
    },
  });

  const runner = ctx.createRunner([send]);

  const started = await runner.start(send, {
    params: { label: 'glass' },
    principal: 'sender',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await entered.promise;

  await ctx.createRunner([send]).cancel(started.operationId);

  release.resolve(undefined);

  await runner.run(started.operationId);

  const stored = await ctx.readOperation(started.operationId);

  expect({ effects, state: stored?.state, dispatch: stored?.steps[1]?.state }).toStrictEqual({
    effects: ['wrap', 'unwrap'],
    state: 'cancelled',
    dispatch: 'queued',
  });
});

test.each([
  { phase: 'final', expected: ['dispatch', 'dispatch', 'dispatch', 'dispatch', 'notify'] },
  { phase: 'after', expected: ['dispatch', 'notify', 'notify', 'notify', 'notify'] },
  { phase: 'write', expected: ['dispatch', 'notify'] },
])('it parks after three throws in $phase and retries without undoing', async (row) => {
  const phase = row.phase;

  const ctx = await setupTest();

  const effects: string[] = [];
  const issue: { phase: string } = { phase };

  const send = defineOperation({
    kind: 'parcel.send',
    parseParams: parseRecordingParams,
    steps: {
      wrap: {
        onRestart: 'rerun',
        run: () => Promise.resolve(undefined),
        undo: () => {
          effects.push('unwrap');

          return Promise.resolve();
        },
      },
      dispatch: {
        kind: 'final',
        onRestart: 'rerun',
        run: () => {
          effects.push('dispatch');

          if (issue.phase === 'final') {
            return Promise.reject(new Error('busy'));
          }

          return Promise.resolve({
            kind: 'done' as const,
            write: () => {
              if (issue.phase === 'write') {
                return Promise.reject(new Error('busy'));
              }

              return Promise.resolve();
            },
          });
        },
      },
      notify: {
        kind: 'after',
        onRestart: 'rerun',
        run: () => {
          effects.push('notify');

          if (issue.phase === 'after') {
            return Promise.reject(new Error('busy'));
          }

          return Promise.resolve(undefined);
        },
      },
    },
  });

  const runner = ctx.createRunner([send]);

  const started = await runner.start(send, {
    params: { label: 'glass' },
    principal: 'sender',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(started.operationId);

  const parked = runner.readParked(started.operationId);

  issue.phase = 'fixed';

  await runner.recover();

  const stored = await ctx.readOperation(started.operationId);

  expect({
    parked,
    now: runner.readParked(started.operationId),
    effects,
    pauses: ctx.pauses,
    state: stored?.state,
  }).toStrictEqual({
    parked: { why: phase === 'after' ? 'notify: busy' : 'dispatch: busy' },
    now: null,
    effects: [...row.expected],
    pauses: [1000, 1000],
    state: 'succeeded',
  });
});

test('it waits for a child started during a step before moving on', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();

  const child = defineOperation({
    kind: 'parcel.wrap',
    parseParams: parseRecordingParams,
    steps: {
      wrap: {
        onRestart: 'rerun',
        run: async () => {
          entered.resolve();

          await release.promise;

          effects.push('wrap');
        },
      },
    },
  });

  const parent = defineOperation({
    kind: 'parcel.send',
    parseParams: parseRecordingParams,
    steps: {
      prepare: {
        onRestart: 'rerun',
        run: async (context) => {
          await runner.start(child, {
            params: { label: 'glass' },
            principal: 'sender',
            targetId: null,
            parentId: context.operationId,
            retryKey: null,
          });
        },
      },
      send: {
        onRestart: 'rerun',
        run: () => {
          effects.push('send');

          return Promise.resolve(undefined);
        },
      },
    },
  });

  const runner = ctx.createRunner([child, parent]);

  const started = await runner.start(parent, {
    params: { label: 'glass' },
    principal: 'sender',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await entered.promise;

  release.resolve();

  await runner.run(started.operationId);

  expect(effects).toStrictEqual(['wrap', 'send']);
});

test.each(['missing', 'changed', 'removed', 'moved'] as const)(
  'it refuses a cancel when a %s definition hides a completed final step',
  async (change) => {
    const ctx = await setupTest();

    const effects: string[] = [];
    const blocked = { value: true };

    const parcel = defineOperation({
      kind: 'parcel.send',
      parseParams: parseRecordingParams,
      steps: {
        wrap: {
          onRestart: 'rerun',
          run: () => Promise.resolve(undefined),
          undo: () => {
            effects.push('unwrap');

            return Promise.resolve();
          },
        },
        send: {
          kind: 'final',
          onRestart: 'rerun',
          run: () => {
            effects.push('send');

            return Promise.resolve({ kind: 'done' as const });
          },
        },
        notify: {
          kind: 'after',
          onRestart: 'rerun',
          run: () =>
            blocked.value ? Promise.reject(new Error('busy')) : Promise.resolve(undefined),
        },
      },
    });

    const before = ctx.createRunner([parcel]);

    const started = await before.start(parcel, {
      params: { label: 'glass' },
      principal: 'sender',
      targetId: null,
      parentId: null,
      retryKey: null,
    });

    await before.run(started.operationId);

    const changed = buildRecordingOperation(
      'parcel.send',
      [buildRecordingStep({ name: 'notify' })],
      [],
    );

    const plain = { onRestart: 'rerun' as const, run: () => Promise.resolve(undefined) };

    const removed = defineOperation({
      kind: 'parcel.send',
      parseParams: parseRecordingParams,
      steps: { wrap: plain, send: plain, notify: plain },
    });

    const moved = defineOperation({
      kind: 'parcel.send',
      parseParams: parseRecordingParams,
      steps: {
        wrap: plain,
        send: plain,
        notify: {
          kind: 'final',
          onRestart: 'rerun',
          run: () => Promise.resolve({ kind: 'done' as const }),
        },
      },
    });

    const definitions = { missing: [], changed: [changed], removed: [removed], moved: [moved] }[
      change
    ];

    const other = ctx.createRunner(definitions);

    await other.recover();

    const refused = await other.cancel(started.operationId);

    blocked.value = false;

    await ctx.createRunner([parcel]).recover();

    const operation = await ctx.readOperation(started.operationId);

    expect({
      refused,
      parked: other.readParked(started.operationId),
      effects,
      state: operation?.state,
      cancel: operation?.cancelRequested,
    }).toStrictEqual({
      refused: 'TOO_LATE',
      parked: { why: expect.stringContaining('parcel.send') },
      effects: ['send'],
      state: 'succeeded',
      cancel: false,
    });
  },
);

test.each(['run', 'undo'] as const)(
  'it parks a parent whose %s queued a child in a separate transaction',
  async (phase) => {
    const ctx = await setupTest();

    const effects: string[] = [];

    const child = buildRecordingOperation(
      'parcel.wrap',
      [buildRecordingStep({ name: 'wrap' })],
      effects,
    );

    const queueChild = async (parentId: string) => {
      await ctx.db.transaction().execute((trx) =>
        queueOperation(
          trx,
          child,
          {
            params: { label: 'glass' },
            principal: 'sender',
            targetId: null,
            parentId,
            retryKey: null,
            now: 456,
          },
          buildTimeSortedIds(),
        ),
      );
    };

    const parent = defineOperation({
      kind: 'parcel.send',
      parseParams: parseRecordingParams,
      steps: {
        reserve: {
          onRestart: 'rerun',
          run: () => Promise.resolve(undefined),
          undo: () => {
            effects.push('release');

            return Promise.resolve();
          },
        },
        prepare: {
          onRestart: 'rerun',
          run: async (context): Promise<undefined> => {
            if (phase === 'run') {
              await queueChild(context.operationId);
            }
          },
          undo: (context) => queueChild(context.operationId),
        },
        send: { onRestart: 'rerun', run: () => Promise.reject(new Error('closed')) },
      },
    });

    const runner = ctx.createRunner([parent, child]);

    const started = await runner.start(parent, {
      params: { label: 'glass' },
      principal: 'sender',
      targetId: null,
      parentId: null,
      retryKey: null,
    });

    await runner.run(started.operationId);

    const stored = await ctx.readOperation(started.operationId);

    expect({
      effects,
      state: stored?.state,
      undo: stored?.steps[1]?.undoneAt,
      step: stored?.steps[1]?.state,
      reason: runner.readParked(started.operationId),
    }).toStrictEqual({
      effects: [],
      state: 'running',
      undo: null,
      step: phase === 'run' ? 'running' : 'succeeded',
      reason: { why: expect.stringContaining('waiting for child') },
    });
  },
);

test('it commits the undo write with the undone step and retries both on rollback', async () => {
  const ctx = await setupTest();

  const attempts = { count: 0 };

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: parseRecordingParams,
    steps: {
      cut: {
        onRestart: 'rerun',
        run: () => Promise.resolve({}),
        undo: () =>
          Promise.resolve(async (trx: DurableQueries) => {
            attempts.count += 1;

            await appendEvent(trx, {
              kind: 'rail.freed',
              at: 456,
              operationId: null,
              targetId: null,
              payload: {},
            });

            if (attempts.count === 1) {
              throw new Error('storage busy');
            }
          }),
      },
      fit: { onRestart: 'rerun', run: () => Promise.reject(new Error('too wide')) },
    },
  });

  const runner = ctx.createRunner([shelf]);

  const queued = await runner.start(shelf, {
    params: { label: 'rail' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(queued.operationId);

  const result = await ctx.readOperation(queued.operationId);
  const events = await ctx.readEvents();

  expect(attempts.count).toBe(2);
  expect(result?.steps[0]?.undoneAt).toBe(1_800_000_000_000);

  const freed =
    events.kind === 'events' ? events.events.filter((event) => event.kind === 'rail.freed') : [];

  expect(freed).toHaveLength(1);
});

test.each(['success', 'unchanged'] as const)(
  'it samples the outcome only for a successful final step ending in %s',
  async (outcome) => {
    const ctx = await setupTest();

    const records: string[] = [];

    const shelf = defineOperation<RecordingParams>({
      kind: 'shelf.build',
      parseParams: parseRecordingParams,
      steps: {
        install: {
          kind: 'final',
          onRestart: 'rerun',
          run: () => {
            if (outcome === 'unchanged') {
              return Promise.resolve({ kind: 'unchanged', why: 'missing pin' } as const);
            }

            return Promise.resolve({ kind: 'done', result: 'installed' } as const);
          },
        },
      },
      prepareSuccess: (operation) => {
        records.push(String(operation.result));

        return Promise.resolve({ result: 'checked' });
      },
    });

    const runner = ctx.createRunner([shelf]);

    const started = await runner.start(shelf, {
      params: { label: 'rail' },
      principal: 'owner',
      targetId: null,
      parentId: null,
      retryKey: null,
    });

    await runner.run(started.operationId);

    const result = await ctx.readOperation(started.operationId);

    const expected = outcome === 'success' ? ['installed'] : [];
    const value = outcome === 'success' ? 'checked' : null;

    expect(records).toStrictEqual(expected);
    expect(result?.result).toBe(value);
  },
);
