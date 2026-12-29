import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { FORK_KIND } from './fork-params';
import { readVmHolds } from './read-held-vm-ids';
import { FORCED_SLEEP_KIND, SLEEP_KIND } from './sleep-params';

test.each([
  { kind: SLEEP_KIND, targetId: 'elm' },
  { kind: FORCED_SLEEP_KIND, targetId: 'elm' },
  { kind: FORK_KIND, targetId: 'fork' },
])('it keeps the source VM at risk when undoing $kind', async (work) => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: work.kind,
    targetId: work.targetId,
    params: { vmId: 'current', impId: 'elm', forkId: 'fork' },
    state: 'undoing',
    nowMs: 1000,
  });

  const holds = await readVmHolds(ctx.db);

  expect(holds).toStrictEqual(new Map([['current', { impID: 'elm', undo: true }]]));
});

test('it leaves a queued sleep outside the undo holds', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: SLEEP_KIND,
    targetId: 'elm',
    params: { vmId: 'current', impId: 'elm' },
    state: 'queued',
    nowMs: 1000,
  });

  const holds = await readVmHolds(ctx.db);

  expect(holds).toStrictEqual(new Map());
});
