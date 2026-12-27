import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { readImpById } from '../../platform/db/list-imps';
import { buildSeeder } from '../../test-utils/build-seeder';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { writeImpFact } from './write-imp-fact';

async function setupTest() {
  const clock = createFakeClock();

  const deps = await createTestDatabase(clock.now);

  return { ...deps, clock, seed: buildSeeder(deps) };
}

test('it refuses a late sleep of a VM that another VM replaced', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_799_999_999_000);

  const current = await ctx.seed.runningImp();
  const head = await ctx.db.log.readHead();

  const changed = await ctx.db.transaction().execute((trx) =>
    writeImpFact(trx, {
      id: current.id,
      at: 1_800_000_000_000,
      fact: {
        kind: 'sleeping',
        vmID: 'v_first',
        sleptAt: new Date(1_800_000_000_000),
        detail: { trigger: 'idle' },
      },
    }),
  );

  const after = await readImpById(ctx.db, current.id);
  const events = await readLoggedEvents(ctx.db, head);

  expect(changed).toBeNull();
  expect(after).toStrictEqual(current);
  expect(events).toBeEmpty();
});

test('it logs a wake with the new VM and counts that wake once', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_799_999_999_000);

  const sleeping = await ctx.seed.sleepingImp();
  const head = await ctx.db.log.readHead();

  const changed = await ctx.db.transaction().execute((trx) =>
    writeImpFact(trx, {
      id: sleeping.id,
      at: 1_800_000_000_000,
      fact: {
        kind: 'running',
        vmID: 'v_second',
        firecrackerVersion: 'v1.17.0',
        detail: { durationMs: 21 },
      },
    }),
  );

  const stored = await readImpById(ctx.db, sleeping.id);
  const events = await readLoggedEvents(ctx.db, head);

  const expected = {
    ...sleeping,
    state: 'running' as const,
    vmId: 'v_second',
    error: null,
    hasOopsHold: false,
    sleptAt: null,
    awakeSince: new Date(1_800_000_000_000),
    firecrackerVersion: 'v1.17.0',
    wakeCount: sleeping.wakeCount + 1,
  };

  expect(changed).toStrictEqual(expected);
  expect(stored).toStrictEqual(expected);

  expect(events).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: expected,
      reason: 'woke',
      detail: { durationMs: 21 },
      seq: head + 1,
      at: new Date(1_800_000_000_000),
    },
  ]);
});
