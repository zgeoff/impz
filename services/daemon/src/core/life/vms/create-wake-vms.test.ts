import { expect, test } from 'bun:test';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { buildMockTemplateWakeParams } from '../../../test-utils/vm/build-mock-template-wake-params';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { buildStubWakeDependencies } from '../../../test-utils/vm/build-stub-wake-dependencies';
import type { VMRecords, VmWakes } from '../../../vm/runtime/vm-runtime';
import { createWakeVMs } from './create-wake-vms';

type VMRecord = NonNullable<ReturnType<VMRecords['read']>>;

function setupTest() {
  const calls: string[] = [];

  // the records that the driver keeps, by VM ID
  const records = new Map<string, VMRecord>();

  const wakes: VmWakes = {
    launch: (plan) => {
      calls.push(`launch ${plan.vmId}`);

      return Promise.resolve({});
    },
    inspect: (vmID) => {
      const phase = records.has(vmID) ? 'launched' : 'gone';

      return Promise.resolve(phase);
    },
    liftLimit: () => {
      calls.push('lift');
    },
    checkSandbox: () => {},
    loadMemory: () => Promise.reject(new Error('the driver call is not stubbed')),
    resume: () => Promise.reject(new Error('the driver call is not stubbed')),
    applyLimit: () => {
      calls.push('apply');
    },
    waitForGuest: () => Promise.reject(new Error('the driver call is not stubbed')),
    waitForParkedGuest: () => Promise.reject(new Error('the driver call is not stubbed')),
    claimParkedGuest: () => Promise.reject(new Error('the driver call is not stubbed')),
    waitForClaimedGuest: () => Promise.reject(new Error('the driver call is not stubbed')),
    claimGuest: () => Promise.reject(new Error('the driver call is not stubbed')),
    forgetCgroup: (vmID) => {
      calls.push(`forget ${vmID}`);
    },
  };

  const findVMs = createWakeVMs({
    findRuntime: () => ({
      wakes,
      records: {
        read: (vmID) => records.get(vmID) ?? null,
        stop: (vmID) => {
          const record = records.get(vmID);

          calls.push(`stop ${vmID}`);

          if (record !== undefined) {
            records.set(vmID, { ...record, isStopped: true });
          }

          return Promise.resolve();
        },
        remove: (vmID) => {
          records.delete(vmID);
        },
      },
      probeVmGone: () => true,
    }),
    findCalls: () =>
      buildStubWakeDependencies({
        limitGuestMemory: (impID) => {
          calls.push(`size ${impID}`);

          return Promise.resolve();
        },
        writeVmEnd: (end) => {
          calls.push(`end ${end.vmID} ${end.how}`);

          return Promise.resolve(false);
        },
        releaseGrant: (_impID, vmID) => {
          calls.push(`release ${vmID}`);

          return Promise.resolve();
        },
      }),
    now: () => 0,
  });

  const admit = () => {
    calls.push('admit');

    return Promise.resolve();
  };

  return { calls, records, admit, findVMs, lease: buildMockSlotLease() };
}

test('#launch asks for the memory, then sizes the limit to the guest, then launches', async () => {
  const ctx = setupTest();
  const params = buildMockWakeParams();
  const memory = { vmstate: '/vmstate', memFile: '/mem' };

  await ctx.findVMs().launch({ ...params, memory }, ctx.lease, ctx.admit);

  expect(ctx.calls).toStrictEqual(['admit', 'size imp-1', 'launch v_wake']);
});

test('#launch sizes no limit for the restore of a boot template', async () => {
  const ctx = setupTest();
  const params = buildMockTemplateWakeParams();
  const memory = { vmstate: '/vmstate', memFile: '/mem' };

  await ctx.findVMs().launch({ ...params, memory }, ctx.lease, ctx.admit);

  expect(ctx.calls).toStrictEqual(['admit', 'launch v_wake']);
});

test('#launch gives back the memory of a start that is refused after its grant', async () => {
  const ctx = setupTest();
  const params = buildMockWakeParams();
  const memory = { vmstate: '/vmstate', memFile: '/mem' };

  const launched = ctx
    .findVMs()
    .launch({ ...params, memory }, ctx.lease, () => Promise.reject(new Error('no traffic')));

  await expect(launched).rejects.toThrow('no traffic');

  expect(ctx.calls).toStrictEqual(['release v_wake']);
});

test('#launch writes no second end for a VM whose cut launch was stopped', async () => {
  const ctx = setupTest();
  const params = buildMockWakeParams();
  const memory = { vmstate: '/vmstate', memFile: '/mem' };

  ctx.records.set('v_wake', {
    impID: 'imp-1',
    pid: 42,
    launchedAtMs: 0,
    hasLaunched: false,
    isStopped: false,
  });

  await ctx.findVMs().removeUnfinishedLaunch('v_wake');
  await ctx.findVMs().inspect('v_wake');
  await ctx.findVMs().launch({ ...params, memory }, ctx.lease, ctx.admit);

  expect(ctx.calls).toStrictEqual([
    'stop v_wake',
    'end v_wake stopped',
    'admit',
    'size imp-1',
    'launch v_wake',
  ]);
});

test('#applyLimit sizes no limit again for a VM that this process launched', async () => {
  const ctx = setupTest();
  const params = buildMockWakeParams();
  const memory = { vmstate: '/vmstate', memFile: '/mem' };

  await ctx.findVMs().launch({ ...params, memory }, ctx.lease, ctx.admit);
  await ctx.findVMs().applyLimit(params);

  expect(ctx.calls).toStrictEqual(['admit', 'size imp-1', 'launch v_wake', 'apply']);
});

test('#runForCaller forgets the cgroup and the size of a wake that ended', async () => {
  const ctx = setupTest();
  const params = buildMockWakeParams();
  const memory = { vmstate: '/vmstate', memFile: '/mem' };

  await ctx
    .findVMs()
    .runForCaller('v_wake', undefined, () =>
      ctx.findVMs().launch({ ...params, memory }, ctx.lease, ctx.admit),
    );

  await ctx.findVMs().applyLimit(params);

  expect(ctx.calls).toStrictEqual([
    'admit',
    'size imp-1',
    'launch v_wake',
    'forget v_wake',
    'size imp-1',
    'apply',
  ]);
});

test('#applyLimit sizes the limit first for a VM that an earlier process launched', async () => {
  const ctx = setupTest();

  await ctx.findVMs().applyLimit(buildMockWakeParams());

  expect(ctx.calls).toStrictEqual(['size imp-1', 'apply']);
});

test.each([
  { isStopped: false, found: { pid: 42 } },
  { isStopped: true, found: null },
])('#findVM returns $found for a record whose stop is $isStopped', (row) => {
  const ctx = setupTest();

  ctx.records.set('v_wake', {
    impID: 'imp-1',
    pid: 42,
    launchedAtMs: 0,
    hasLaunched: true,
    isStopped: row.isStopped,
  });

  const found = ctx.findVMs().findVM('v_wake');

  expect(found).toStrictEqual(row.found);
});

test.each([
  { hasLaunched: false, isRemoved: true, calls: ['stop v_wake', 'end v_wake stopped'] },
  { hasLaunched: true, isRemoved: false, calls: [] },
] as const)(
  '#removeUnfinishedLaunch stops a VM only when its launch was cut ($isRemoved)',
  async (row) => {
    const ctx = setupTest();

    ctx.records.set('v_wake', {
      impID: 'imp-1',
      pid: 42,
      launchedAtMs: 0,
      hasLaunched: row.hasLaunched,
      isStopped: false,
    });

    const isRemoved = await ctx.findVMs().removeUnfinishedLaunch('v_wake');

    expect({ isRemoved, calls: ctx.calls }).toStrictEqual({
      isRemoved: row.isRemoved,
      calls: [...row.calls],
    });
  },
);
