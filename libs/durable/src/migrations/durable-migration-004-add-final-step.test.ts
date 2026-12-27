import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import type { Transaction } from 'kysely';
import { Migrator } from 'kysely/migration';
import invariant from 'tiny-invariant';
import type { DurableTables } from '../durable-tables';
import { createChangeSignal } from '../operations/create-change-signal';
import { createOperationRunner } from '../operations/create-operation-runner';
import { readOperation } from '../operations/read-operation';
import { buildRecordingOperation } from '../test-utils/build-recording-operation';
import { buildRecordingStep } from '../test-utils/build-recording-step';
import { openTestConnection } from '../test-utils/create-test-durable-database';
import { durableMigrations } from './durable-migrations';

async function setupTest() {
  const sqlite = new Database(':memory:');

  const db = openTestConnection(sqlite);

  onTestFinished(() => db.destroy());

  const migrator = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve({ ...durableMigrations }) },
  });

  const previous = await migrator.migrateTo('durable_003_create_reconcilers');

  invariant(previous.error === undefined);

  return { db, sqlite, migrator };
}

test('it resumes an interrupted operation from the preceding schema with no final step', async () => {
  const ctx = await setupTest();

  ctx.sqlite.run(`INSERT INTO operations
 (id,kind,principal,params,state,current_step,cancel_requested,revision,created_at,started_at)
 VALUES ('parcel-7','parcel.wrap','clerk','{"label":"linen"}','running','wrap',0,2,100,101)`);

  ctx.sqlite.run(`INSERT INTO operation_steps
 (operation_id,position,name,state,started_at,undo_record)
 VALUES ('parcel-7',0,'wrap','running',102,'{"spool":8}')`);

  const effects: string[] = [];

  const wrap = buildRecordingOperation(
    'parcel.wrap',
    [buildRecordingStep({ name: 'wrap' })],
    effects,
  );

  const runner = createOperationRunner({
    ids: buildTimeSortedIds(),
    now: () => 123,
    pause: () => Promise.resolve(),
    withTransaction: <T>(work: (trx: Transaction<DurableTables>) => Promise<T>) =>
      ctx.db.transaction().execute(work),
    changes: createChangeSignal(),
    log: { warning: () => {} },
    definitions: [wrap],
  });

  const upgrade = await ctx.migrator.migrateToLatest();

  await runner.recover();

  const stored = await readOperation(ctx.db, 'parcel-7');

  expect({
    error: upgrade.error,
    final: stored?.finalStep,
    state: stored?.state,
    undo: stored?.steps[0]?.undoRecord,
    effects,
  }).toStrictEqual({
    error: undefined,
    final: null,
    state: 'succeeded',
    undo: { spool: 8 },
    effects: ['wrap'],
  });
});
