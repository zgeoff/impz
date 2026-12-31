import { expect, test } from 'bun:test';
import { readSnapshotPlan } from './read-snapshot-plan';

test.each([
  {
    name: 'a VM that tracks its dirty pages',
    config: { hugePages: 'None', isTrackingDirtyPages: true },
    isHandlerServing: false,
    plan: { type: 'Diff', isOnBase: true },
  },
  {
    name: 'a VM that does not track its dirty pages',
    config: { hugePages: 'None', isTrackingDirtyPages: false },
    isHandlerServing: false,
    plan: { type: 'Full', isOnBase: false },
  },
  {
    name: 'a 2M VM that no page handler serves',
    config: { hugePages: '2M', isTrackingDirtyPages: false },
    isHandlerServing: false,
    plan: { type: 'Diff', isOnBase: false },
  },
  {
    name: 'a 2M VM that a page handler serves',
    config: { hugePages: '2M', isTrackingDirtyPages: false },
    isHandlerServing: true,
    plan: { type: 'Diff', isOnBase: true },
  },
] as const)('it plans the snapshot of $name', async (row) => {
  const api = { loadMachineConfig: () => Promise.resolve(row.config) };

  const plan = await readSnapshotPlan(api, row.isHandlerServing);

  expect(plan).toStrictEqual({ ...row.plan });
});

test('it plans a Full snapshot of a VM whose machine config cannot be read', async () => {
  const api = { loadMachineConfig: () => Promise.reject(new Error('no config')) };

  const plan = await readSnapshotPlan(api, false);

  expect(plan).toStrictEqual({ type: 'Full', isOnBase: false });
});
