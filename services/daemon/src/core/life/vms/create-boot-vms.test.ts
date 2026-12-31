import { expect, test } from 'bun:test';
import { buildStubWakeDependencies } from '../../../test-utils/vm/build-stub-wake-dependencies';
import type { VmBoots } from '../../../vm/runtime/vm-runtime';
import { createBootVMs } from './create-boot-vms';

function setupTest() {
  const calls: string[] = [];

  const boots: VmBoots = {
    launch: () => Promise.reject(new Error('the driver call is not stubbed')),
    inspect: () => Promise.reject(new Error('the driver call is not stubbed')),
    configure: () => Promise.reject(new Error('the driver call is not stubbed')),
    resume: () => Promise.reject(new Error('the driver call is not stubbed')),
    waitForGuest: () => Promise.reject(new Error('the driver call is not stubbed')),
    buildFailure: () => new Error('the driver call is not stubbed'),
    setupCgroup: (placement) => {
      calls.push(`set up ${placement.impId}`);

      if (placement.jailUid !== null) {
        throw new Error('no cgroup for a jail');
      }
    },
    forgetCgroup: (impID) => {
      calls.push(`forget ${impID}`);
    },
  };

  const findVMs = createBootVMs({
    findRuntime: () => ({
      boots,
      records: {
        read: () => null,
        stop: () => Promise.reject(new Error('the driver call is not stubbed')),
        remove: () => {},
      },
      probeVmGone: () => true,
    }),
    findCalls: () => buildStubWakeDependencies(),
    now: () => 0,
  });

  const runBoot = (jailUid: number | null, run: () => Promise<string>) =>
    findVMs().runForCaller(
      {
        vmId: 'v_boot',
        impId: 'imp-1',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 512,
        jailUid,
      },
      run,
    );

  return { calls, runBoot };
}

test('it makes the cgroup before the boot of a waiting caller, and forgets one that no launch took', async () => {
  const ctx = setupTest();

  const booted = await ctx.runBoot(null, () => {
    ctx.calls.push('boot');

    return Promise.resolve('ready');
  });

  expect({ booted, calls: ctx.calls }).toStrictEqual({
    booted: 'ready',
    calls: ['set up imp-1', 'boot', 'forget imp-1'],
  });
});

test('it forgets the cgroup of a boot that fails', async () => {
  const ctx = setupTest();
  const booted = ctx.runBoot(null, () => Promise.reject(new Error('the kernel is missing')));

  await expect(booted).rejects.toThrow('the kernel is missing');

  expect(ctx.calls).toStrictEqual(['set up imp-1', 'forget imp-1']);
});

test('it refuses a jailed boot that can have no cgroup before it runs', async () => {
  const ctx = setupTest();

  const booted = ctx.runBoot(900_001, () => {
    ctx.calls.push('boot');

    return Promise.resolve('ready');
  });

  await expect(booted).rejects.toThrow('no cgroup for a jail');

  expect(ctx.calls).toStrictEqual(['set up imp-1']);
});
