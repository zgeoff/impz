import { expect, test } from 'bun:test';
import type { VmSleeps } from '../../../vm/runtime/vm-runtime';
import { buildSnapshotPaths } from '../../../vm/storage/build-imp-paths';
import { createSleepVMs } from './create-sleep-vms';
import type { SleepVMs } from './types';

interface SnapshotPlan {
  type: 'Full' | 'Diff';
  isOnBase: boolean;
}

function setupTest() {
  const calls: string[] = [];

  // what the driver says the snapshot can be, which a test changes
  const snapshot: SnapshotPlan = { type: 'Diff', isOnBase: true };

  const sleeps: VmSleeps = {
    requireProcess: () => 42,
    setupCgroup: (vm) => {
      calls.push(`set up ${vm.vmId}`);
    },
    forgetCgroup: (vmID) => {
      calls.push(`forget ${vmID}`);
    },
    checkMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
    inspect: () => Promise.reject(new Error('the driver call is not stubbed')),
    liftLimits: () => {
      calls.push('lift');
    },
    applyLimit: () => {
      calls.push('apply');
    },
    createMemoryFiles: () => Promise.resolve({ ...snapshot }),
    useMemoryBase: () => {
      calls.push('use base');
    },
    finishMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
    closeStreams: () => {},
    removeStoppedVM: () => Promise.reject(new Error('the driver call is not stubbed')),
    pause: () => Promise.reject(new Error('the driver call is not stubbed')),
    resume: () => Promise.reject(new Error('the driver call is not stubbed')),
    probeSharedSocket: () => false,
    writeMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
    readDirtyTracking: () => Promise.reject(new Error('the driver call is not stubbed')),
    loseBase: () => {},
    commitMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
    removeFiles: () => {},
    removeGroup: () => Promise.reject(new Error('the driver call is not stubbed')),
  };

  const findVMs = createSleepVMs({
    findRuntime: () => ({
      sleeps,
      records: {
        read: () => null,
        stop: () => Promise.reject(new Error('the driver call is not stubbed')),
        remove: () => {},
      },
    }),
    findCalls: () => ({
      limitGuestMemory: (impID, _vmID, pluggedMib) => {
        calls.push(`size ${impID} to ${String(pluggedMib)}`);

        return Promise.resolve();
      },
    }),
  });

  const copyMemoryBase = (base: Parameters<SleepVMs['copyMemoryBase']>[2]) =>
    findVMs().copyMemoryBase(
      {
        vmId: 'v_one',
        impId: 'imp-1',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 512,
        jailUid: null,
      },
      buildSnapshotPaths('/stage'),
      base,
    );

  return { calls, findVMs, snapshot, copyMemoryBase };
}

test('#copyMemoryBase copies the memory the guest woke from, then has the diff build on it', async () => {
  const ctx = setupTest();

  const base = await ctx.copyMemoryBase({
    artifactId: 'sl-0',
    clone: () => {
      ctx.calls.push('clone');

      return Promise.resolve();
    },
  });

  expect({ base, calls: ctx.calls }).toStrictEqual({
    base: { snapshotType: 'Diff', timings: { copyBase: expect.toBeNumber() } },
    calls: ['clone', 'use base'],
  });
});

test.each([
  { name: 'fails', clone: () => Promise.reject(new Error('the disk is full')) },
  {
    name: 'throws before it starts',
    clone: () => {
      throw new Error('"sl 0" is not a storage key');
    },
  },
])('#copyMemoryBase takes a full snapshot when the copy of the base $name', async (row) => {
  const ctx = setupTest();

  const base = await ctx.copyMemoryBase({ artifactId: 'sl-0', clone: row.clone });

  expect({ base, calls: ctx.calls }).toStrictEqual({
    base: { snapshotType: 'Full', timings: { copyBaseFailed: expect.toBeNumber() } },
    calls: [],
  });
});

test.each(['Full', 'Diff'] as const)(
  '#copyMemoryBase copies nothing for a %s snapshot that builds on no base',
  async (type) => {
    const ctx = setupTest();

    ctx.snapshot.type = type;
    ctx.snapshot.isOnBase = false;

    const base = await ctx.copyMemoryBase({
      artifactId: 'sl-0',
      clone: () => Promise.reject(new Error('nothing copies a base here')),
    });

    expect({ base, calls: ctx.calls }).toStrictEqual({
      base: { snapshotType: type, timings: {} },
      calls: [],
    });
  },
);

test('it sizes the limit to what the guest holds plugged before it lifts the limits of a cut sleep', async () => {
  const ctx = setupTest();

  await ctx.findVMs().liftLimits({
    vmId: 'v_one',
    impId: 'imp-1',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
    pluggedMib: 256,
  });

  expect(ctx.calls).toStrictEqual(['size imp-1 to 256', 'lift']);
});

test('it sizes no limit for a sleep whose caller waits, and sizes it again after that sleep', async () => {
  const ctx = setupTest();

  const vm = {
    vmId: 'v_one',
    impId: 'imp-1',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
    pluggedMib: 256,
  };

  await ctx.findVMs().runForCaller(vm, () => ctx.findVMs().liftLimits(vm));
  await ctx.findVMs().applyLimit(vm);

  expect(ctx.calls).toStrictEqual([
    'set up v_one',
    'lift',
    'forget v_one',
    'size imp-1 to 256',
    'apply',
  ]);
});

test('#runForCaller gives the sleep its process, and forgets the cgroup of one that fails', async () => {
  const ctx = setupTest();

  const vm = {
    vmId: 'v_one',
    impId: 'imp-1',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
  };

  const slept = ctx
    .findVMs()
    .runForCaller(vm, (pid) => Promise.reject(new Error(`process ${pid} is stuck`)));

  await expect(slept).rejects.toThrow('process 42 is stuck');

  expect(ctx.calls).toStrictEqual(['set up v_one', 'forget v_one']);
});
