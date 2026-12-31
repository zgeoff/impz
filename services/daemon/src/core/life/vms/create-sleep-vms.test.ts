import { expect, test } from 'bun:test';
import type { VmSleeps } from '../../../vm/runtime/vm-runtime';
import { createSleepVMs } from './create-sleep-vms';

function setupTest() {
  const calls: string[] = [];

  const sleeps: VmSleeps = {
    runForCaller: (_vm, run) => run(42),
    checkMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
    inspect: () => Promise.reject(new Error('the driver call is not stubbed')),
    liftLimits: () => {
      calls.push('lift');
    },
    applyLimit: () => {
      calls.push('apply');
    },
    copyMemoryBase: () => Promise.reject(new Error('the driver call is not stubbed')),
    pause: () => Promise.reject(new Error('the driver call is not stubbed')),
    resume: () => Promise.reject(new Error('the driver call is not stubbed')),
    probeSharedSocket: () => false,
    writeMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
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

  return { calls, findVMs };
}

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

  expect(ctx.calls).toStrictEqual(['lift', 'size imp-1 to 256', 'apply']);
});
