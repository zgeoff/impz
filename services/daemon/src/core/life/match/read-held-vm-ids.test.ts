import { expect, test } from 'bun:test';
import { CAPTURE_KIND } from '../../../platform/db/read-open-captures';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { FORCED_SLEEP_KIND, SLEEP_KIND } from '../../../vm/runtime/sleep-params';
import { readHeldVmIds, readVmHolds } from './read-held-vm-ids';

test.each([
  { kind: SLEEP_KIND, params: { vmId: 'current', impId: 'elm' } },
  { kind: FORCED_SLEEP_KIND, params: { vmId: 'current', impId: 'elm' } },
  {
    kind: CAPTURE_KIND,
    params: {
      memory: {
        vmId: 'current',
        impId: 'elm',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 256,
        jailUid: null,
        base: null,
        pluggedMib: null,
        trigger: 'memory fork',
        meta: {},
      },
    },
  },
])('it keeps the source VM at risk when undoing $kind', async (work) => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, { ...work, targetId: 'elm', state: 'undoing', nowMs: 1000 });

  const holds = await readVmHolds(ctx.db);

  expect(holds).toStrictEqual(new Map([['current', { impID: 'elm', undo: true }]]));
});

test('it holds the VM whose memory an open capture takes', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: CAPTURE_KIND,
    params: {
      memory: {
        vmId: 'current',
        impId: 'elm',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 256,
        jailUid: null,
        base: null,
        pluggedMib: null,
        trigger: 'memory fork',
        meta: {},
      },
    },
    targetId: 'elm',
    state: 'queued',
    nowMs: 1000,
  });

  const held = await readHeldVmIds(ctx.db);

  expect(held).toStrictEqual(new Set(['current']));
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
