import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import type { SnapshotPlan } from '../backends/firecracker/types';
import { buildSnapshotPaths } from '../storage/build-imp-paths';
import { createVmSleeps } from './create-vm-sleeps';
import { snapshotTypeFile } from './snapshot-type-file';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-vm-sleeps-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const target = buildSnapshotPaths(join(dataDir, 'stage'));

  // what the VM's snapshot can be, by turn; the test queues it
  const plans: SnapshotPlan[] = [];

  // the type kept beside the files at each moment that they were made anew
  const typesAtCreate: (string | null)[] = [];

  const sleeps = createVmSleeps({
    steps: {
      checkMemory: () => Promise.reject(new Error('the step is not stubbed')),
      commitMemory: () => Promise.reject(new Error('the step is not stubbed')),
      createMemoryFiles: () => {
        typesAtCreate.push(snapshotTypeFile.read(target));

        const plan = plans.shift();

        return plan === undefined
          ? Promise.reject(new Error('the test queued no plan'))
          : Promise.resolve(plan);
      },
      finishMemory: () => Promise.reject(new Error('the step is not stubbed')),
      inspect: () => Promise.reject(new Error('the step is not stubbed')),
      pause: () => Promise.reject(new Error('the step is not stubbed')),
      readDirtyTracking: () => Promise.reject(new Error('the step is not stubbed')),
      resume: () => Promise.reject(new Error('the step is not stubbed')),
      writeMemory: () => Promise.reject(new Error('the step is not stubbed')),
    },
    runner: { removeJail: () => Promise.reject(new Error('the runner call is not stubbed')) },
    groups: createGroupIndex(dataDir),
    finder: {
      findGroup: () => null,
      probeSharedSocket: () => false,
      requireGroup: () => {
        throw new Error('the VM has no group here');
      },
    },
    findVmPaths: (impID) => buildTestVmPaths(dataDir, impID),
    cgroups: { remove: () => Promise.reject(new Error('the cgroup call is not stubbed')) },
    closeStreams: () => {},
    setUpLiveCgroup: () => null,
  });

  const vm = {
    vmId: 'v_one',
    impId: 'imp-1',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
  };

  return {
    sleeps,
    target,
    plans,
    typesAtCreate,
    createMemoryFiles: (base: Readonly<{ artifactId: string }> | null) =>
      sleeps.createMemoryFiles(vm, target, base),
  };
}

test('#createMemoryFiles plans a full snapshot for a guest that woke from no memory', async () => {
  const ctx = setupTest();

  ctx.plans.push({ type: 'Diff', isOnBase: true });

  const plan = await ctx.createMemoryFiles(null);

  expect({ plan, kept: snapshotTypeFile.read(ctx.target) }).toStrictEqual({
    plan: { type: 'Full', isOnBase: false },
    kept: 'Full',
  });
});

test('#createMemoryFiles keeps the snapshot a full one until the base is in its file', async () => {
  const ctx = setupTest();

  ctx.plans.push({ type: 'Diff', isOnBase: true });

  const plan = await ctx.createMemoryFiles({ artifactId: 'sl-0' });

  const before = snapshotTypeFile.read(ctx.target);

  ctx.sleeps.useMemoryBase(ctx.target);

  expect({ plan, before, after: snapshotTypeFile.read(ctx.target) }).toStrictEqual({
    plan: { type: 'Diff', isOnBase: true },
    before: 'Full',
    after: 'Diff',
  });
});

test('#createMemoryFiles drops the diff of an earlier run before it makes the files anew', async () => {
  const ctx = setupTest();

  ctx.plans.push({ type: 'Diff', isOnBase: true }, { type: 'Diff', isOnBase: true });

  await ctx.createMemoryFiles({ artifactId: 'sl-0' });

  ctx.sleeps.useMemoryBase(ctx.target);

  await ctx.createMemoryFiles({ artifactId: 'sl-0' });

  expect(ctx.typesAtCreate).toStrictEqual(['Full', 'Full']);
});
