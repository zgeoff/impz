import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { waitFor } from '@zgeoff/testing';
import type { Kysely, KyselyPlugin, Transaction } from 'kysely';
import invariant from 'tiny-invariant';
import type { DurableTables } from '../durable-tables';
import { readEventsAfter } from '../events/read-events-after';
import { buildRecordingOperation } from '../test-utils/build-recording-operation';
import type { RecordingParams, ResolveCall } from '../test-utils/build-recording-operation';
import { buildRecordingStep } from '../test-utils/build-recording-step';
import { collectNetEffects } from '../test-utils/collect-net-effects';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { openTestDurableDatabase } from '../test-utils/open-test-durable-database';
import { createChangeSignal } from './create-change-signal';
import { createOperationRunner } from './create-operation-runner';
import type { OperationDefinition, StepResolution } from './define-operation';
import type { OperationState } from './move-operation';
import type { StepState } from './move-step';
import { queueOperation } from './queue-operation';
import { readOperation } from './read-operation';

async function setupTest() {
  const database = await createTestDurableDatabase();

  const warnings: { message: string; properties: Readonly<Record<string, unknown>> }[] = [];

  return {
    db: database.db,
    warnings,
    createRunner: (
      db: Kysely<DurableTables>,
      definitions: readonly OperationDefinition<RecordingParams>[],
    ) =>
      createOperationRunner({
        ids: buildTimeSortedIds(),
        withTransaction: <T>(run: (trx: Transaction<DurableTables>) => Promise<T>) =>
          db.transaction().execute(run),
        definitions,
        changes: createChangeSignal(),
        now: () => 1_800_000_000_000,
        log: {
          warning: (message, properties) => {
            warnings.push({ message, properties });
          },
        },
      }),
    reopen: () => openTestDurableDatabase(database.stack, database.path),
    readOperation: (db: Kysely<DurableTables>, id: string) => readOperation(db, id),
    readEvents: (db: Kysely<DurableTables>) => readEventsAfter(db, { after: 0, limit: 100 }),
  };
}

test('it reruns a step that reruns when the process stopped before the step’s commit', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure' }),
      buildRecordingStep({ name: 'cut', run: 'hang' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure' }),
      buildRecordingStep({ name: 'cut' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(effects).toStrictEqual(['measure', 'cut', 'cut', 'assemble']);
  expect(operation?.state).toBe('succeeded');
});

test('it fails the operation and undoes the steps up to one that fails on a restart', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({
        name: 'cut',
        run: 'hang',
        onRestart: 'fail',
        writesUndo: true,
        undo: 'succeed',
      }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', onRestart: 'fail', writesUndo: true, undo: 'succeed' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(effects).toStrictEqual(['measure', 'cut', 'undo cut', 'undo measure']);

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'failed',
      error: { code: 'interrupted', message: 'the process stopped during step cut' },
    }),
  );
});

test('it fails the operation and undoes the steps when the process stopped before a step that fails on a restart', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', run: 'hang', onRestart: 'fail' }),
    ],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', onRestart: 'fail' }),
    ],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  // the stopped process committed measure and had not yet started cut
  await ctx.db
    .updateTable('operation_steps')
    .set({ state: 'queued', started_at: null })
    .where('operation_id', '=', started.operationId)
    .where('name', '=', 'cut')
    .execute();

  effects.length = 0;

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(effects).toStrictEqual(['undo measure']);

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'failed',
      error: { code: 'interrupted', message: 'the process stopped before step cut' },
    }),
  );
});

test('it ends the operation unknown and reruns nothing when a step with an unknown effect was running', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', run: 'hang', onRestart: 'unknown' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', onRestart: 'unknown' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(effects).toStrictEqual(['measure', 'cut']);

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'unknown',
      currentStep: 'cut',
      error: { code: 'unknown', message: 'the effect of step cut is unknown' },
      steps: [
        expect.objectContaining({ name: 'measure', state: 'succeeded' }),
        expect.objectContaining({ name: 'cut', state: 'unknown' }),
        expect.objectContaining({ name: 'assemble', state: 'queued' }),
      ],
    }),
  );
});

test.each<{
  answer: StepResolution;
  cutState: StepState;
  effects: string[];
  state: OperationState;
  steps: StepState[];
}>([
  {
    answer: 'rerun',
    cutState: 'succeeded',
    effects: ['measure', 'cut', 'cut', 'assemble'],
    state: 'succeeded',
    steps: ['succeeded', 'succeeded', 'succeeded'],
  },
  {
    answer: 'succeeded',
    cutState: 'succeeded',
    effects: ['measure', 'cut', 'assemble'],
    state: 'succeeded',
    steps: ['succeeded', 'succeeded', 'succeeded'],
  },
  {
    answer: 'fail',
    cutState: 'failed',
    effects: ['measure', 'cut', 'undo cut', 'undo measure'],
    state: 'failed',
    steps: ['succeeded', 'failed', 'queued'],
  },
])(
  'it acts on the $answer answer for a running step that resolves after a restart',
  async (row) => {
    const ctx = await setupTest();

    const effects: string[] = [];
    const resolveCalls: ResolveCall[] = [];

    const hung = buildRecordingOperation(
      'shelf.build',
      [
        buildRecordingStep({ name: 'measure', undo: 'succeed' }),
        buildRecordingStep({
          name: 'cut',
          run: 'hang',
          onRestart: 'unknown',
          writesUndo: true,
          undo: 'succeed',
        }),
        buildRecordingStep({ name: 'assemble' }),
      ],
      effects,
    );

    const shelf = buildRecordingOperation(
      'shelf.build',
      [
        buildRecordingStep({ name: 'measure', undo: 'succeed' }),
        buildRecordingStep({
          name: 'cut',
          onRestart: 'unknown',
          resolve: row.answer,
          writesUndo: true,
          undo: 'succeed',
        }),
        buildRecordingStep({ name: 'assemble' }),
      ],
      effects,
      resolveCalls,
    );

    const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
      params: { label: 'oak' },
      principal: 'owner',
      targetId: 'shelf-1',
      parentId: null,
      retryKey: null,
    });

    await waitFor(() => {
      expect(effects).toContain('cut');
    });

    const db = ctx.reopen();

    await ctx.createRunner(db, [shelf]).recover();

    const operation = await ctx.readOperation(db, started.operationId);

    expect(effects).toStrictEqual(row.effects);
    expect(operation?.state).toBe(row.state);
    expect(operation?.steps.map((step) => step.state)).toStrictEqual(row.steps);

    expect(resolveCalls).toStrictEqual([
      {
        step: 'cut',
        operationId: started.operationId,
        targetId: 'shelf-1',
        params: { label: 'oak' },
        undoRecord: { step: 'cut', label: 'oak' },
      },
    ]);

    const events = await ctx.readEvents(db);

    const cutEvent = expect.objectContaining({
      kind: 'operation.step',
      operationId: started.operationId,
      payload: expect.objectContaining({ step: 'cut', state: row.cutState }),
    });

    expect(events).toStrictEqual({ kind: 'events', events: expect.arrayContaining([cutEvent]) });
    expect(operation?.result).toBeNull();
  },
);

test('it records the interrupted code when a resolved step fails', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'hang', onRestart: 'unknown' })],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', onRestart: 'unknown', resolve: 'fail' })],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(operation?.error).toStrictEqual({
    code: 'interrupted',
    message: 'the process stopped during step cut',
  });
});

test('it leaves the operation unknown and logs when a step’s resolve throws', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'cut', run: 'hang', onRestart: 'unknown' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'cut', onRestart: 'unknown', resolve: 'throw' }),
      buildRecordingStep({ name: 'assemble' }),
    ],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(effects).toStrictEqual(['cut']);

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'unknown',
      error: { code: 'unknown', message: 'the effect of step cut is unknown' },
    }),
  );

  expect(ctx.warnings).toStrictEqual([
    {
      message: 'resolving step {step} of operation {operationId} failed: {error}',
      properties: {
        step: 'cut',
        operationId: started.operationId,
        error: 'the inspection of cut failed',
      },
    },
    {
      message: 'operation {operationId} of kind {kind} was open at startup: {move}',
      properties: { operationId: started.operationId, kind: 'shelf.build', move: 'unknown-step' },
    },
  ]);
});

test('it logs each operation that was open when the process stopped, with its recovery move', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'hang' }), buildRecordingStep({ name: 'assemble' })],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' }), buildRecordingStep({ name: 'assemble' })],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  expect(ctx.warnings).toStrictEqual([
    {
      message: 'operation {operationId} of kind {kind} was open at startup: {move}',
      properties: { operationId: started.operationId, kind: 'shelf.build', move: 'resume' },
    },
  ]);
});

test('it logs nothing at startup when no operation was open', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' }), buildRecordingStep({ name: 'assemble' })],
    effects,
  );

  const runner = ctx.createRunner(ctx.db, [shelf]);

  const started = await runner.start(shelf, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(async () => {
    const operation = await ctx.readOperation(ctx.db, started.operationId);

    expect(operation?.state).toBe('succeeded');
  });

  await ctx.createRunner(ctx.reopen(), [shelf]).recover();

  expect(ctx.warnings).toStrictEqual([]);
});

test('it runs the undo again when the process stopped before the undo’s commit', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'hang' }),
      buildRecordingStep({ name: 'cut', run: 'fail' }),
    ],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [
      buildRecordingStep({ name: 'measure', undo: 'succeed' }),
      buildRecordingStep({ name: 'cut', run: 'fail' }),
    ],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('undo measure');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);

  expect(effects).toStrictEqual(['measure', 'undo measure', 'undo measure']);

  expect(operation).toStrictEqual(
    expect.objectContaining({
      state: 'failed',
      error: { code: 'step_failed', message: 'cut failed' },
    }),
  );
});

test('it runs a queued operation that never started', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut' })],
    effects,
  );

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

  await ctx.createRunner(ctx.db, [shelf]).recover();

  const operation = await ctx.readOperation(ctx.db, queued.operationId);

  expect(effects).toStrictEqual(['cut']);
  expect(operation?.state).toBe('succeeded');
});

test('it ends every operation succeeded or fully undone wherever the process stops', async () => {
  const ctx = await setupTest();

  const outcomes: { reached: string; state: string | undefined; kept: string[] }[] = [];

  const steps = [
    buildRecordingStep({ name: 'measure', undo: 'succeed' }),
    buildRecordingStep({ name: 'cut', onRestart: 'fail', writesUndo: true, undo: 'succeed' }),
    buildRecordingStep({ name: 'assemble' }),
  ];

  for (let stopAt = 1; outcomes.at(-1)?.reached !== 'finished'; stopAt += 1) {
    invariant(stopAt < 100, 'the operation never ran to its end');

    const database = await createTestDurableDatabase();

    const effects: string[] = [];
    const shelf = buildRecordingOperation('shelf.build', steps, effects);
    const stopped = Promise.withResolvers<'stopped'>();
    const calls = { count: 0 };

    const before = createOperationRunner({
      ids: buildTimeSortedIds(),
      withTransaction: <T>(run: (trx: Transaction<DurableTables>) => Promise<T>): Promise<T> => {
        calls.count += 1;

        if (calls.count <= stopAt) {
          return database.db.transaction().execute(run);
        }

        stopped.resolve('stopped');

        return Promise.withResolvers<T>().promise;
      },
      definitions: [shelf],
      changes: createChangeSignal(),
      now: () => 1_800_000_000_000,
      log: { warning: () => {} },
    });

    const started = await before.start(shelf, {
      params: { label: 'oak' },
      principal: 'owner',
      targetId: null,
      parentId: null,
      retryKey: null,
    });

    const finished = (async () => {
      await before.run(started.operationId);

      return 'finished';
    })();

    const reached = await Promise.race([finished, stopped.promise]);

    const db = openTestDurableDatabase(database.stack, database.path);

    await ctx.createRunner(db, [shelf]).recover();

    const operation = await ctx.readOperation(db, started.operationId);

    outcomes.push({ reached, state: operation?.state, kept: collectNetEffects(effects) });
  }

  expect(outcomes).toSatisfyAll(
    (outcome: (typeof outcomes)[number]) =>
      (outcome.state === 'succeeded' &&
        outcome.kept.join(',') === ['measure', 'cut', 'assemble'].join(',')) ||
      (outcome.state === 'failed' && outcome.kept.length === 0),
  );

  expect(outcomes.map((outcome) => outcome.state)).toIncludeAllMembers(['succeeded', 'failed']);
});

test('it runs the effect of a running step again after a restart, but not its start', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', start: 'write', run: 'hang' })],
    effects,
  );

  const shelf = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', start: 'write' })],
    effects,
  );

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();

  await ctx.createRunner(db, [shelf]).recover();

  const operation = await ctx.readOperation(db, started.operationId);
  const events = await ctx.readEvents(db);

  expect({
    effects,
    state: operation?.state,
    startWrites:
      events.kind === 'events' ? events.events.filter((event) => event.kind === 'start.cut') : [],
  }).toStrictEqual({
    effects: ['start cut', 'cut', 'cut'],
    state: 'succeeded',
    startWrites: [expect.objectContaining({ kind: 'start.cut' })],
  });
});

test('it never commits a start write without the step’s running row wherever the process stops', async () => {
  const ctx = await setupTest();

  const outcomes: {
    reached: string;
    stoppedBeforeStatement: number;
    step: StepState | undefined;
    startWrites: number;
  }[] = [];

  // the first transaction queues the operation. The process stops before transaction number
  // stopAt begins (statement -1), before one of its statements runs, or once they all ran and
  // before it commits.
  for (let stopAt = 2; outcomes.at(-1)?.reached !== 'finished'; stopAt += 1) {
    invariant(stopAt < 100, 'the operation never ran to its end');

    for (let statement = -1; ; statement += 1) {
      invariant(statement < 100, 'the transaction never ran to its end');

      const database = await createTestDurableDatabase();

      const shelf = buildRecordingOperation(
        'shelf.build',
        [buildRecordingStep({ name: 'cut', start: 'write' })],
        [],
      );

      const stopped = Promise.withResolvers<'stopped'>();
      const calls = { count: 0, statements: 0, hasStopped: false };

      const stopBeforeStatement: KyselyPlugin = {
        transformQuery: (args) => {
          if (calls.statements === statement) {
            calls.hasStopped = true;
            throw new Error('the process stopped before a statement');
          }

          calls.statements += 1;

          return args.node;
        },
        transformResult: (args) => Promise.resolve(args.result),
      };

      const runner = createOperationRunner({
        ids: buildTimeSortedIds(),
        withTransaction: async <T>(
          run: (trx: Transaction<DurableTables>) => Promise<T>,
        ): Promise<T> => {
          calls.count += 1;

          if (calls.count < stopAt || (calls.count === stopAt && statement === -1)) {
            return database.db.transaction().execute(run);
          }

          if (calls.count === stopAt) {
            await database.db
              .transaction()
              .execute(async (trx) => {
                await run(trx.withPlugin(stopBeforeStatement));

                throw new Error('the process stopped before the commit');
              })
              .catch(() => {});
          }

          stopped.resolve('stopped');

          return Promise.withResolvers<T>().promise;
        },
        definitions: [shelf],
        changes: createChangeSignal(),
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

      const finished = (async () => {
        await runner.run(started.operationId);

        return 'finished';
      })();

      const reached = await Promise.race([finished, stopped.promise]);

      const db = openTestDurableDatabase(database.stack, database.path);

      const operation = await ctx.readOperation(db, started.operationId);
      const events = await ctx.readEvents(db);

      outcomes.push({
        reached,
        stoppedBeforeStatement: calls.hasStopped ? statement : -1,
        step: operation?.steps[0]?.state,
        startWrites:
          events.kind === 'events'
            ? events.events.filter((event) => event.kind === 'start.cut').length
            : 0,
      });

      if (reached === 'finished' || (statement >= 0 && !calls.hasStopped)) {
        break;
      }
    }
  }

  expect(outcomes).toSatisfyAll(
    (outcome: (typeof outcomes)[number]) =>
      (outcome.step === 'queued') === (outcome.startWrites === 0),
  );

  expect(outcomes.map((outcome) => outcome.step)).toIncludeAllMembers(['queued', 'running']);

  // the transaction that starts the step has the step's update, the operation's update, an event
  // and the program's write: a stop before the program's write is among the cases
  const startStops = outcomes.filter(
    (outcome) => outcome.stoppedBeforeStatement >= 3 && outcome.step === 'queued',
  );

  expect(startStops).not.toBeEmpty();
});

test('it leaves an open operation of a deferred kind unrun until the caller runs it', async () => {
  const ctx = await setupTest();

  const effects: string[] = [];

  const hung = buildRecordingOperation(
    'shelf.build',
    [buildRecordingStep({ name: 'cut', run: 'hang' })],
    effects,
  );

  const shelf = {
    ...buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], effects),
    isRecoveryDeferred: true,
  };

  const started = await ctx.createRunner(ctx.db, [hung]).start(hung, {
    params: { label: 'oak' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await waitFor(() => {
    expect(effects).toContain('cut');
  });

  const db = ctx.reopen();
  const runner = ctx.createRunner(db, [shelf]);

  await runner.recover();

  const waiting = await ctx.readOperation(db, started.operationId);

  const effectsAfterRecovery = [...effects];

  await runner.runDeferred();

  await waitFor(async () => {
    const finished = await ctx.readOperation(db, started.operationId);

    expect(finished?.state).toBe('succeeded');
  });

  expect(effectsAfterRecovery).toStrictEqual(['cut']);
  expect(effects).toStrictEqual(['cut', 'cut']);
  expect(waiting?.state).toBe('running');
});
