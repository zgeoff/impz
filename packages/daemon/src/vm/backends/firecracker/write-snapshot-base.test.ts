import { expect, test } from 'bun:test';
import type { FirecrackerClient } from './firecracker-client';
import { writeSnapshotBase } from './write-snapshot-base';

function setupTest(
  config: { readonly hugePages: 'None' | '2M'; readonly isTrackingDirtyPages: boolean } | null,
) {
  const cloned: string[] = [];

  const api: Pick<FirecrackerClient, 'loadMachineConfig'> = {
    loadMachineConfig: () =>
      config === null ? Promise.reject(new Error('no config')) : Promise.resolve(config),
  };

  const cloneBase = () => {
    cloned.push('cloned');

    return Promise.resolve();
  };

  return { api, cloned, cloneBase };
}

test('#writeSnapshotBase clones the base and takes a Diff for a VM that tracks its dirty pages', async () => {
  const ctx = setupTest({ hugePages: 'None', isTrackingDirtyPages: true });

  const plan = await writeSnapshotBase(ctx.api, {
    isHandlerServing: false,
    cloneBase: ctx.cloneBase,
  });

  expect({ plan, cloned: ctx.cloned }).toStrictEqual({
    plan: { step: 'copyBase', type: 'Diff' },
    cloned: ['cloned'],
  });
});

test('#writeSnapshotBase takes a Full snapshot of a VM that does not track its dirty pages', async () => {
  const ctx = setupTest({ hugePages: 'None', isTrackingDirtyPages: false });

  const plan = await writeSnapshotBase(ctx.api, {
    isHandlerServing: false,
    cloneBase: ctx.cloneBase,
  });

  expect({ plan, cloned: ctx.cloned }).toStrictEqual({
    plan: { step: null, type: 'Full' },
    cloned: [],
  });
});

test('#writeSnapshotBase takes a Full snapshot of a VM with no base to clone', async () => {
  const ctx = setupTest({ hugePages: 'None', isTrackingDirtyPages: true });

  const plan = await writeSnapshotBase(ctx.api, { isHandlerServing: false, cloneBase: null });

  expect(plan).toStrictEqual({ step: null, type: 'Full' });
});

test('#writeSnapshotBase takes a Full snapshot, and says the copy failed, when the base cannot be cloned', async () => {
  const ctx = setupTest({ hugePages: 'None', isTrackingDirtyPages: true });

  const plan = await writeSnapshotBase(ctx.api, {
    isHandlerServing: false,
    cloneBase: () => Promise.reject(new Error('no such file')),
  });

  expect(plan).toStrictEqual({ step: 'copyBaseFailed', type: 'Full' });
});

test('#writeSnapshotBase takes a Diff of a 2M VM that no page handler serves, with no copy', async () => {
  const ctx = setupTest({ hugePages: '2M', isTrackingDirtyPages: false });

  const plan = await writeSnapshotBase(ctx.api, {
    isHandlerServing: false,
    cloneBase: ctx.cloneBase,
  });

  expect({ plan, cloned: ctx.cloned }).toStrictEqual({
    plan: { step: null, type: 'Diff' },
    cloned: [],
  });
});

test('#writeSnapshotBase clones the base of a 2M VM that a page handler serves', async () => {
  const ctx = setupTest({ hugePages: '2M', isTrackingDirtyPages: false });

  const plan = await writeSnapshotBase(ctx.api, {
    isHandlerServing: true,
    cloneBase: ctx.cloneBase,
  });

  expect({ plan, cloned: ctx.cloned }).toStrictEqual({
    plan: { step: 'copyBase', type: 'Diff' },
    cloned: ['cloned'],
  });
});

test('#writeSnapshotBase takes a Full snapshot of a VM whose machine config cannot be read', async () => {
  const ctx = setupTest(null);

  const plan = await writeSnapshotBase(ctx.api, {
    isHandlerServing: false,
    cloneBase: ctx.cloneBase,
  });

  expect(plan).toStrictEqual({ step: null, type: 'Full' });
});
