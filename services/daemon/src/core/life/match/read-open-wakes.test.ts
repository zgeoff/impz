import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { CLAIM_WAKE_KIND, WAKE_KIND } from '../../../vm/runtime/wake-params';
import { probeOpenWake, readOpenWakes } from './read-open-wakes';

test('#readOpenWakes returns the params of each wake that is queued or undoing, and none that ended', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: 'imp-queued', vmId: 'v_imp-queued' }),
    targetId: 'imp-queued',
    state: 'queued',
    nowMs: 1000,
  });

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: 'imp-undoing', vmId: 'v_imp-undoing' }),
    targetId: 'imp-undoing',
    state: 'undoing',
    nowMs: 2000,
  });

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: 'imp-ended', vmId: 'v_imp-ended' }),
    targetId: 'imp-ended',
    state: 'ended',
    nowMs: 3000,
  });

  const open = await readOpenWakes(ctx.db);

  expect(open.map((wake) => wake.impId)).toStrictEqual(['imp-queued', 'imp-undoing']);
});

test('#readOpenWakes leaves out an open operation of another kind', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: 'vm.boot',
    params: { vmId: 'v_boot' },
    targetId: 'imp-boot',
    state: 'queued',
    nowMs: 1000,
  });

  const open = await readOpenWakes(ctx.db);

  expect(open).toStrictEqual([]);
});

test('#probeOpenWake says whether an open wake targets the imp', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: buildMockWakeParams({ impId: 'imp-one', vmId: 'v_imp-one' }),
    targetId: 'imp-one',
    state: 'queued',
    nowMs: 1000,
  });

  const answers = [await probeOpenWake(ctx.db, 'imp-one'), await probeOpenWake(ctx.db, 'imp-two')];

  expect(answers).toStrictEqual([true, false]);
});

test('#readOpenWakes returns a wake that an earlier impd queued, which names its memory by creation time', async () => {
  const ctx = await createTestDatabase();

  await seedOperation(ctx.db, {
    kind: WAKE_KIND,
    params: {
      vmId: 'v_old',
      impId: 'imp-old',
      slot: 1,
      cpu: { limit: null, weight: 100 },
      memoryMib: 256,
      jailUid: null,
      readOnlyFiles: [],
      hugePages: null,
      memoryCreatedAt: 1_700_000_000_000,
      expectedAgentVersion: null,
    },
    targetId: 'imp-old',
    state: 'undoing',
    nowMs: 1000,
  });

  const open = await readOpenWakes(ctx.db);

  expect(open.map((wake) => ({ vmId: wake.vmId, memory: wake.memory }))).toStrictEqual([
    { vmId: 'v_old', memory: null },
  ]);
});

test('#readOpenWakes returns an open claim wake with its claim', async () => {
  const ctx = await createTestDatabase();

  const claim = {
    kind: 'reidentify' as const,
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: true,
  };

  await seedOperation(ctx.db, {
    kind: CLAIM_WAKE_KIND,
    params: buildMockWakeParams({ impId: 'imp-claim', claim }),
    targetId: 'imp-claim',
    state: 'queued',
    nowMs: 1000,
  });

  const open = await readOpenWakes(ctx.db);

  expect(open.map((wake) => wake.claim)).toStrictEqual([claim]);
});
