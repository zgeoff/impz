import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { SLEEP_KIND } from '../../../vm/runtime/sleep-params';
import { readOpenSleeps } from './read-open-sleeps';

test('#readOpenSleeps returns the params of a sleep that is queued or undoing, and none that ended', async () => {
  const ctx = await createTestDatabase();

  for (const [state, impId] of [
    ['queued', 'imp-queued'],
    ['undoing', 'imp-undoing'],
    ['ended', 'imp-ended'],
  ] as const) {
    await seedOperation(ctx.db, {
      kind: SLEEP_KIND,
      params: {
        vmId: `v_${impId}`,
        impId,
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 256,
        jailUid: null,
        target: null,
        base: null,
        pluggedMib: null,
        commit: null,
      },
      targetId: impId,
      state,
      nowMs: 1000,
    });
  }

  const open = await readOpenSleeps(ctx.db);

  expect(open.map((sleep) => sleep.impId).toSorted()).toStrictEqual(['imp-queued', 'imp-undoing']);
});

test('#readOpenSleeps returns a sleep that an earlier impd queued, which names no base memory', async () => {
  const ctx = await createTestDatabase();

  const snapshot = {
    vmId: 'v_old',
    impId: 'imp-old',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 256,
    jailUid: null,
    target: {
      snapshotDir: '/imps/imp-old/snapshot',
      vmstate: '/imps/imp-old/snapshot/vmstate',
      memFile: '/imps/imp-old/snapshot/mem',
      memTouched: '/imps/imp-old/snapshot/mem.touched',
      snapshotMeta: '/imps/imp-old/snapshot/meta.json',
    },
    pluggedMib: null,
    commit: null,
  };

  await seedOperation(ctx.db, {
    kind: 'vm.sleep',
    params: snapshot,
    targetId: 'imp-old',
    state: 'undoing',
    nowMs: 1000,
  });

  const open = await readOpenSleeps(ctx.db);

  expect(open).toStrictEqual([{ ...snapshot, base: null }]);
});

test('it keeps the required callbacks of an open forced sleep', async () => {
  const ctx = await createTestDatabase();

  const forced = {
    vmId: 'v_ash',
    impId: 'ash',
    slot: 2,
    cpu: { limit: null, weight: 100 },
    memoryMib: 256,
    jailUid: null,
    target: null,
    base: null,
    pluggedMib: null,
    commit: { trigger: 'forced', prepareMs: 14, meta: {} },
    notice: { to: 'sleeping', how: 'forced', required: ['catalog'] },
  };

  await seedOperation(ctx.db, {
    kind: 'vm.forced-sleep',
    params: forced,
    targetId: forced.impId,
    state: 'queued',
    nowMs: 1000,
  });

  const open = await readOpenSleeps(ctx.db);

  expect(open).toStrictEqual([forced]);
});
