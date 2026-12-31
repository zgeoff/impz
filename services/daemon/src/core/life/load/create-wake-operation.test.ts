import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationDefinition } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createVmSteps } from '../../../drivers/vm/create-vm-steps';
import type { NetAttachment, SlotLease } from '../../../platform/db/slot-lease';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { ABSENT_PID } from '../../../test-utils/vm/absent-pid';
import { buildMockTemplateWakeParams } from '../../../test-utils/vm/build-mock-template-wake-params';
import { buildMockWakeParams } from '../../../test-utils/vm/build-mock-wake-params';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { buildStubWakeDependencies } from '../../../test-utils/vm/build-stub-wake-dependencies';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { createGroupIndex } from '../../../vm/backends/firecracker/create-group-index';
import type { GroupIndex } from '../../../vm/backends/firecracker/create-group-index';
import type { JailUser } from '../../../vm/backends/firecracker/create-jails';
import { readGroupRecord } from '../../../vm/backends/firecracker/group-record';
import type { GroupRecord } from '../../../vm/backends/firecracker/group-record';
import { probeProcessAlive } from '../../../vm/backends/firecracker/start-firecracker';
import { startUffdHandler } from '../../../vm/backends/firecracker/start-uffd-handler';
import { createVmRunner } from '../../../vm/backends/firecracker/vm-runner';
import { createGroupFinder } from '../../../vm/runtime/create-group-finder';
import { createVmCgroupSetup } from '../../../vm/runtime/create-vm-cgroup-setup';
import { createVMRecords } from '../../../vm/runtime/create-vm-records';
import { createVmWakes } from '../../../vm/runtime/create-vm-wakes';
import type { VmPhase } from '../../../vm/runtime/vm-runtime';
import type { WakeParams } from '../../../vm/runtime/wake-params';
import { LeaseLostError } from '../leases/lease-lost-error';
import { createWakeVMs } from '../vms/create-wake-vms';
import { createWakeOperation } from './create-wake-operation';

type VmWakesDeps = Parameters<typeof createVmWakes>[0];

// what the driver under the operation is built on, which a test changes one part of
interface TestDriver extends Pick<
  VmWakesDeps,
  'describeFailure' | 'findGroup' | 'findJail' | 'findVmPaths' | 'steps'
> {
  readonly groups: GroupIndex;
  readonly wake: ReturnType<typeof buildStubWakeDependencies>;
  readonly setupCgroup: VmWakesDeps['cgroups']['take'];
  readonly setupLiveCgroup: VmWakesDeps['cgroups']['setUpLive'];
}

// the jail uid that the VM's launch recorded, and the jail that the setting gives now
interface TestJails {
  readonly launchedUid: number | null;
  readonly current: JailUser | null;
}

function setupTest(
  phase: VmPhase,
  stage: NonNullable<GroupRecord['stage']> | 'none' = 'launched',
  attachment?: NetAttachment,
  jails?: TestJails,
) {
  const calls: string[] = [];
  const admitted: string[] = [];

  const admission: { requests: unknown[]; refusal: Error | null } = {
    requests: [],
    refusal: null,
  };

  // whether the caller of a boot template restore still makes the imp's disk
  const disk = { isPending: true };
  const launchPlans: unknown[] = [];
  const loadPlans: unknown[] = [];
  const paths = buildTestVmPaths('/data', 'imp-1');

  const granted = new Set<string>();

  // whether a record names the VM, as one does until its removal and again from the next launch
  const recorded = { isKept: true };

  const steps: TestDriver['steps'] = {
    launch: (plan) => {
      calls.push('launch');
      launchPlans.push(plan);

      recorded.isKept = true;

      return Promise.resolve({});
    },
    inspect: () => Promise.resolve(phase),
    configureBoot: () => Promise.reject(new Error('the step call is not stubbed')),
    loadMemory: (_handle, plan) => {
      calls.push('load');
      loadPlans.push(plan);

      return Promise.resolve();
    },
    resume: () => {
      calls.push('resume');

      return Promise.resolve();
    },
    waitForGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    waitForParkedGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    claimGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    checkMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    createMemoryFiles: () => Promise.reject(new Error('the step call is not stubbed')),
    pause: () => Promise.reject(new Error('the step call is not stubbed')),
    writeMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    readDirtyTracking: () => Promise.reject(new Error('the step call is not stubbed')),
    finishMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    commitMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    stop: (handle) => {
      calls.push(`stop ${handle.vmId}`);

      return Promise.resolve();
    },
  };

  const groups: GroupIndex = {
    ...createGroupIndex(null),
    remove: () => {
      calls.push('remove record');

      recorded.isKept = false;
    },
  };

  const held: { lease: SlotLease | null } = {
    lease: buildMockSlotLease({
      impId: 'imp-1',
      slot: 1,
      leaseId: 'lease-1',
      attachment: attachment ?? { kind: 'host-tap', tap: 'imp0' },
    }),
  };

  const driver: TestDriver = {
    steps,
    groups,
    findVmPaths: () => paths,
    findGroup: (handle) =>
      recorded.isKept
        ? {
            record: {
              impId: 'imp-1',
              vmId: handle.vmId,
              jailUid: jails?.launchedUid ?? null,
              vmm: { pid: 4242, startTicks: 0 },
              jailer: null,
              pageHandler: null,
              apiSocket: paths.apiSocket,
              ...(stage !== 'none' && { stage }),
            },
            paths,
            pid: 4242,
            startTicks: 0,
          }
        : null,
    describeFailure: () => ({ reason: 'stubbed', logTail: '' }),
    wake: buildStubWakeDependencies({
      hasGrant: (vmID) => granted.has(vmID),
      releaseGrant: (_impID, vmID) => {
        granted.delete(vmID);

        return Promise.resolve();
      },
      admitImp: (_id, options) => {
        admitted.push(options.handle.vmId);
        admission.requests.push({ options, effects: [...calls] });

        if (admission.refusal !== null) {
          return Promise.reject(admission.refusal);
        }

        granted.add(options.handle.vmId);

        return Promise.resolve();
      },
      writeMemoryUsed: (memFile) => {
        calls.push(`mark ${memFile}`);

        return Promise.resolve();
      },
    }),
    setupCgroup: () => null,
    setupLiveCgroup: (placement) => ({
      procsPath: '/cgroup.procs',
      liftLimit: () => {},
      applyLimit: () => {
        calls.push(`limit ${placement.impId}`);
      },
      liftMemoryLimit: () => {},
    }),
    findJail: () => jails?.current ?? null,
  };

  const createOperation = (overrides: Partial<TestDriver>) => {
    const {
      groups: driverGroups,
      wake,
      setupCgroup,
      setupLiveCgroup,
      ...rest
    } = { ...driver, ...overrides };

    const wakes = createVmWakes({
      ...rest,
      firecrackerBin: 'firecracker',
      templates: null,
      cgroups: { take: setupCgroup, setUpLive: setupLiveCgroup },
    });

    const records = createVMRecords({ steps: rest.steps, groups: driverGroups, finder: rest });

    return createWakeOperation({
      findVMs: createWakeVMs({
        findRuntime: () => ({ wakes, records, probeVmGone: () => true }),
        findCalls: () => wake,
        now: () => 0,
      }),
      findCalls: () => wake,
      awaitDisk: () => Promise.resolve(0),
      isDiskPending: () => disk.isPending,
      openLease: () => Promise.reject(new Error('this wake opens no lease')),
      closeLease: () => Promise.reject(new Error('this wake closes no lease')),
      readOperation: () => Promise.resolve(null),
      readLease: (by) => {
        // a read by slot finds the held lease, and a read by ID finds it only under that ID
        const wanted = { leaseId: held.lease?.leaseId, ...by };

        return Promise.resolve(
          [held.lease].find((lease) => lease?.leaseId === wanted.leaseId) ?? null,
        );
      },
      now: () => 0,
    });
  };

  const operation = createOperation({});

  const resolve = (stepName: string, definition = operation.definition) => {
    const step = definition.steps.find((candidate) => candidate.name === stepName);

    if (step?.resolve === null || step?.resolve === undefined) {
      throw new Error(`step ${stepName} has no resolve`);
    }

    return step.resolve({
      operationId: 'op-1',
      targetId: 'imp-1',
      params: buildMockWakeParams(),
      undoRecord: null,
    });
  };

  const run = (
    stepName: string,
    undoRecord: unknown,
    params: WakeParams = buildMockWakeParams(),
    target: {
      definition?: OperationDefinition<WakeParams, ImpTransaction>;
      signal?: AbortSignal;
    } = {},
  ) => {
    const definition = target.definition ?? operation.definition;
    const step = definition.steps.find((candidate) => candidate.name === stepName);

    invariant(step, `step ${stepName} is missing`);

    return step.run({
      operationId: 'op-1',
      targetId: 'imp-1',
      params,
      signal: target.signal ?? new AbortController().signal,
      undoRecord,
      writeUndo: () => Promise.resolve(),
    });
  };

  const start = (stepName: string) => {
    const step = operation.definition.steps.find((candidate) => candidate.name === stepName);

    invariant(step?.start, `step ${stepName} has no start`);

    return step.start({ operationId: 'op-1', targetId: 'imp-1', params: buildMockWakeParams() });
  };

  return {
    admission,
    admitted,
    granted,
    calls,
    launchPlans,
    loadPlans,
    held,
    recorded,
    disk,
    resolve,
    run,
    start,
    operation,
    createOperation,
  };
}

test.each([
  { step: 'launch', phase: 'gone', resolution: 'rerun', calls: [] },
  { step: 'launch', phase: 'launched', resolution: 'succeeded', calls: [] },
  { step: 'launch', phase: 'loaded', resolution: 'succeeded', calls: [] },
  { step: 'launch', phase: 'paused', resolution: 'succeeded', calls: [] },
  {
    step: 'launch',
    phase: 'unresponsive',
    resolution: 'rerun',
    calls: ['stop v_wake', 'remove record'],
  },
  { step: 'loadMemory', phase: 'gone', resolution: 'rerun', calls: [] },
  { step: 'loadMemory', phase: 'launched', resolution: 'rerun', calls: [] },
  { step: 'loadMemory', phase: 'loaded', resolution: 'succeeded', calls: [] },
  { step: 'loadMemory', phase: 'paused', resolution: 'succeeded', calls: [] },
  {
    step: 'loadMemory',
    phase: 'unresponsive',
    resolution: 'rerun',
    calls: ['stop v_wake', 'remove record'],
  },
  { step: 'resume', phase: 'loaded', resolution: 'rerun', calls: [] },
  { step: 'resume', phase: 'paused', resolution: 'rerun', calls: [] },
  { step: 'resume', phase: 'running', resolution: 'succeeded', calls: ['limit imp-1'] },
  { step: 'resume', phase: 'gone', resolution: 'fail', calls: [] },
  { step: 'resume', phase: 'unresponsive', resolution: 'fail', calls: [] },
] as const)(
  'it resolves the $step step of a wake cut with its VM $phase as $resolution',
  async (row) => {
    const ctx = setupTest(row.phase);

    const resolution = await ctx.resolve(row.step);

    expect({ resolution, calls: ctx.calls }).toStrictEqual({
      resolution: row.resolution,
      calls: [...row.calls],
    });
  },
);

test('it reruns the guest step of a wake that a restart cut, with no resolve to ask', () => {
  const ctx = setupTest('running');

  const step = ctx.operation.definition.steps.find(
    (candidate) => candidate.name === 'waitForGuest',
  );

  expect(step).toMatchObject({ onRestart: 'rerun', resolve: null });
});

test('it gives only the launch step an undo', () => {
  const ctx = setupTest('running');

  const withUndo = ctx.operation.definition.steps
    .filter((step) => step.undo !== null)
    .map((step) => step.name);

  expect(withUndo).toStrictEqual(['launch']);
});

test.each(['launched', 'unresponsive'] as const)(
  'it stops a wake with an unfinished $phase group before rerunning launch',
  async (phase) => {
    const ctx = setupTest(phase, 'none');

    const resolution = await ctx.resolve('launch');

    expect({ resolution, calls: ctx.calls }).toStrictEqual({
      resolution: 'rerun',
      calls: ['stop v_wake', 'remove record'],
    });
  },
);

test.each([{ step: 'launch' }, { step: 'loadMemory' }])(
  'it stops the original VM before rerunning $step when exec briefly hides argv',
  async (row) => {
    const ctx = setupTest('unresponsive');
    const dataDir = mkdtempSync(join(tmpdir(), 'imp-wake-exec-'));

    onTestFinished(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    const paths = buildTestVmPaths(dataDir, 'imp-1');
    const procRoot = join(dataDir, 'proc');
    const procEntry = join(procRoot, '42');
    const cmdline = join(procEntry, 'cmdline');

    mkdirSync(paths.runDir, { recursive: true });
    mkdirSync(procEntry, { recursive: true });
    writeFileSync(join(procEntry, 'stat'), `42 (firecracker) S 1 ${'0 '.repeat(17)}5150 0`);
    writeFileSync(join(procEntry, 'cgroup'), '0::/imps/imp-1\n');
    writeFileSync(cmdline, '');

    const groups = createGroupIndex(dataDir);

    groups.write(paths, {
      impId: paths.impId,
      vmId: 'v_wake',
      jailUid: null,
      vmm: { pid: 42, startTicks: 5150 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });

    const stopped: number[] = [];

    const runner = {
      ...createVmRunner(buildStubJails().jails, {
        run: runCommand,
        spawn: Bun.spawn,
        fetch,
        readFile: readFileSync,
        groups,
        procRoot,
      }),
      stopVm: (pid: number) => {
        stopped.push(pid);

        rmSync(procEntry, { recursive: true });

        return Promise.resolve();
      },
    };

    const findVmPaths = () => paths;
    const finder = createGroupFinder({ runner, groups, findVmPaths });
    let nowMs = 0;

    const steps = createVmSteps({
      dataDir,
      runner,
      groups,
      findVmPaths,
      prepareLaunchPaths: findVmPaths,
      clock: {
        now: () => nowMs,
        sleep: (delayMs) => {
          nowMs += delayMs;

          writeFileSync(cmdline, `firecracker\0--api-sock\0${paths.apiSocket}\0`);

          return Promise.resolve();
        },
      },
    });

    const wake = ctx.createOperation({ steps, groups, findGroup: finder.findGroup, findVmPaths });

    const resolution = await ctx.resolve(row.step, wake.definition);

    expect([resolution, stopped, readGroupRecord(paths)]).toStrictEqual(['rerun', [42], null]);
  },
);

test('it stops the surviving page handler before rerunning an interrupted wake whose VMM exited', async () => {
  const ctx = setupTest('gone');
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-wake-handler-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(dataDir, 'imp-1');
  const memFile = join(dataDir, 'mem');
  const handler = createStubUffdHandler(dataDir);

  mkdirSync(paths.runDir, { recursive: true });
  writeFileSync(memFile, 'pages');

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  const startTicks = readStartTicks(pid, '/proc', true);

  invariant(startTicks !== null);

  onTestFinished(() => {
    if (readStartTicks(pid, '/proc', true) === startTicks) {
      stopPid(pid);
    }
  });

  const groups = createGroupIndex(dataDir);

  groups.write(paths, {
    impId: paths.impId,
    vmId: 'v_wake',
    jailUid: null,
    vmm: { pid: ABSENT_PID, startTicks: 1 },
    jailer: null,
    pageHandler: { pid, startTicks },
    apiSocket: paths.apiSocket,
  });

  const runner = createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    fetch,
    readFile: readFileSync,
    groups,
  });

  const findVmPaths = () => paths;
  const finder = createGroupFinder({ runner, groups, findVmPaths });

  const steps = createVmSteps({
    dataDir,
    runner,
    groups,
    clock: systemClock,
    findVmPaths,
    prepareLaunchPaths: findVmPaths,
  });

  const wake = ctx.createOperation({ steps, groups, findGroup: finder.findGroup, findVmPaths });

  const resolution = await ctx.resolve('launch', wake.definition);

  expect([
    resolution,
    readGroupRecord(paths),
    probeProcessAlive(pid, paths.uffdSocket),
  ]).toStrictEqual(['rerun', null, false]);
});

test('it launches again in a load that finds its VM gone, though no record of the step exists', async () => {
  const ctx = setupTest('gone');

  await ctx.run('loadMemory', null);

  expect(ctx.calls).toStrictEqual(['stop v_wake', 'remove record', 'launch', 'load']);
});

test('it stops the page handler of a dead VM before it prepares the cgroup for the next launch', async () => {
  const ctx = setupTest('gone');

  const wake = ctx.createOperation({
    setupCgroup: () => {
      ctx.calls.push('prepare cgroup');

      return null;
    },
  });

  await ctx.run('loadMemory', null, buildMockWakeParams(), { definition: wake.definition });

  expect(ctx.calls).toStrictEqual([
    'stop v_wake',
    'remove record',
    'prepare cgroup',
    'launch',
    'load',
  ]);
});

test('it does not launch in a load that finds its VM launched', async () => {
  const ctx = setupTest('launched');

  await ctx.run('loadMemory', null);

  expect(ctx.calls).toStrictEqual(['load']);
});

test.each([
  { kind: 'regular', definition: 'definition', claim: null },
  {
    kind: 'claim',
    definition: 'claimDefinition',
    claim: {
      kind: 'reidentify',
      claimId: 'claim-1',
      hostname: 'forked',
      machineId: 'ab'.repeat(16),
      isHostKeyReset: true,
    },
  },
] as const)(
  'it refuses a recovered $kind wake before it launches when memory is unavailable',
  async (row) => {
    const ctx = setupTest('gone');

    const signal = new AbortController().signal;

    const wake = ctx.createOperation({ findGroup: () => null });
    const params = buildMockWakeParams({ vmId: 'v_cut', claim: row.claim });

    ctx.admission.refusal = new Error('the host has no room');

    await expect(
      ctx.run('launch', null, params, { definition: wake[row.definition], signal }),
    ).rejects.toThrow('the host has no room');

    expect({
      admitted: ctx.admitted,
      requests: ctx.admission.requests,
      effects: ctx.calls,
    }).toStrictEqual({
      admitted: ['v_cut'],
      requests: [
        { options: expect.objectContaining({ signal, isBeforeLaunch: true }), effects: [] },
      ],
      effects: [],
    });
  },
);

test.each([
  { phase: 'launched', effects: [] },
  { phase: 'gone', effects: ['stop v_wake', 'remove record'] },
] as const)('it takes a recovered wake grant before loading when its VM is $phase', async (row) => {
  const ctx = setupTest(row.phase);

  await ctx.run('loadMemory', null);

  expect({ admitted: ctx.admitted, requests: ctx.admission.requests }).toStrictEqual({
    admitted: ['v_wake'],
    requests: [{ options: expect.anything(), effects: [...row.effects] }],
  });
});

test('it keeps the recovered launch grant through the load and resume in the same process', async () => {
  const ctx = setupTest('launched');

  ctx.recorded.isKept = false;

  await ctx.run('launch', null);
  await ctx.run('loadMemory', null);
  await ctx.run('resume', null);

  expect({ requests: ctx.admission.requests, effects: ctx.calls }).toStrictEqual({
    requests: [{ options: expect.objectContaining({ isBeforeLaunch: true }), effects: [] }],
    effects: ['launch', 'load', 'mark /artifacts/sl-1/mem', 'resume'],
  });
});

test('it lifts the restored guest limit after admission when recovery was cut after spawn', async () => {
  const ctx = setupTest('launched');

  ctx.recorded.isKept = false;

  const firstRecovery = ctx.createOperation({
    wake: buildStubWakeDependencies({
      admitImp: (_id, options) => {
        ctx.calls.push(`admit relaunch ${options.handle.vmId}`);

        return Promise.resolve();
      },
    }),
  }).definition;

  await ctx.run('launch', null, buildMockWakeParams(), { definition: firstRecovery });

  const resumed = ctx.createOperation({
    setupLiveCgroup: (placement, vmID) => {
      ctx.calls.push(`verify ${placement.impId} owns ${vmID}`);

      return {
        procsPath: '/cgroup.procs',
        liftLimit: () => {
          ctx.calls.push('lift CPU');
        },
        applyLimit: () => {},
        liftMemoryLimit: () => {},
      };
    },
    wake: buildStubWakeDependencies({
      admitImp: (_id, options) => {
        ctx.calls.push(`admit ${options.handle.vmId}`);

        return Promise.resolve();
      },
      limitGuestMemory: (_id, vmID) => {
        ctx.calls.push(`lift memory for ${vmID}`);

        return Promise.resolve();
      },
    }),
  }).definition;

  const resolution = await ctx.resolve('launch', resumed);

  await ctx.run('loadMemory', null, buildMockWakeParams(), { definition: resumed });

  expect({ resolution, calls: ctx.calls }).toStrictEqual({
    resolution: 'succeeded',
    calls: [
      'admit relaunch v_wake',
      'launch',
      'admit v_wake',
      'lift memory for v_wake',
      'verify imp-1 owns v_wake',
      'lift CPU',
      'load',
    ],
  });
});

test('it keeps an interrupted wake from lifting limits or loading without a fresh grant', async () => {
  const ctx = setupTest('launched');

  const refusal = new Error('the host has no room');

  ctx.admission.refusal = refusal;

  const load = ctx.run('loadMemory', null);

  await expect(load).rejects.toBe(refusal);

  expect({ admitted: ctx.admitted, effects: ctx.calls }).toStrictEqual({
    admitted: ['v_wake'],
    effects: [],
  });
});

test('it reruns the load of a wake whose relaunch was cut before its page handler started', async () => {
  const ctx = setupTest('launched', 'none');

  const resolution = await ctx.resolve('loadMemory');

  expect({ resolution, calls: ctx.calls }).toStrictEqual({
    resolution: 'rerun',
    calls: ['stop v_wake', 'remove record'],
  });
});

test('it launches again in a load that finds a group cut before its page handler started', async () => {
  const ctx = setupTest('launched', 'none');

  await ctx.run('loadMemory', null);

  expect(ctx.calls).toStrictEqual(['stop v_wake', 'remove record', 'launch', 'load']);
});

test('it launches the VM of a guest in a namespace inside it and loads its memory onto the namespace tap', async () => {
  const ctx = setupTest('gone', 'launched', {
    kind: 'netns',
    netns: 'imp-dev-7',
    tap: 'tap0',
    hostIf: 'imp1',
  });

  await ctx.run('loadMemory', null);

  expect({ launch: ctx.launchPlans, load: ctx.loadPlans }).toStrictEqual({
    launch: [expect.objectContaining({ netns: 'imp-dev-7' })],
    load: [
      {
        tap: 'tap0',
        vmstate: '/artifacts/sl-1/vmstate',
        memFile: '/artifacts/sl-1/mem',
        vsockPath: '/data/imps/imp-1/run/vsock.sock',
      },
    ],
  });
});

test('it loads the memory of a guest on a host tap with no NIC override', async () => {
  const ctx = setupTest('gone');

  await ctx.run('loadMemory', null);

  expect({ launch: ctx.launchPlans, load: ctx.loadPlans }).toStrictEqual({
    launch: [expect.objectContaining({ netns: null })],
    load: [
      {
        vmstate: '/artifacts/sl-1/vmstate',
        memFile: '/artifacts/sl-1/mem',
        vsockPath: '/data/imps/imp-1/run/vsock.sock',
      },
    ],
  });
});

test('it loads no memory of a fork into a VM launched while the imp has no jail', async () => {
  const ctx = setupTest('launched', 'launched', {
    kind: 'netns',
    netns: 'imp-dev-7',
    tap: 'tap0',
    hostIf: 'imp1',
  });

  const loading = ctx.run(
    'loadMemory',
    null,
    buildMockWakeParams({ fork: { sourceDiskPath: '/source/disk' } }),
  );

  await expect(loading).rejects.toThrow(/restores only in a jail and a namespace/u);

  expect(ctx.calls).toStrictEqual([]);
});

test('it loads no memory of a fork into a VM launched with no jail after the jail is turned on', async () => {
  const ctx = setupTest(
    'launched',
    'launched',
    { kind: 'netns', netns: 'imp-dev-7', tap: 'tap0', hostIf: 'imp1' },
    { launchedUid: null, current: { uid: 100_001, gid: 100_001 } },
  );

  const loading = ctx.run(
    'loadMemory',
    null,
    buildMockWakeParams({ fork: { sourceDiskPath: '/source/disk' } }),
  );

  await expect(loading).rejects.toThrow(/restores only in a jail and a namespace/u);

  expect(ctx.calls).toStrictEqual([]);
});

test('it asks for no RAM for the memory of a fork whose VM has no jail', async () => {
  const ctx = setupTest('launched');

  const loading = ctx.run(
    'loadMemory',
    null,
    buildMockWakeParams({ fork: { sourceDiskPath: '/source/disk' } }),
  );

  await expect(loading).rejects.toThrow(/restores only in a jail and a namespace/u);

  expect(ctx.admitted).toStrictEqual([]);
});

test('it names no survivor when the VM of an undone wake stopped and its record would not go', async () => {
  const ctx = setupTest('launched');

  const wake = ctx.createOperation({
    groups: {
      ...createGroupIndex(null),
      remove: () => {
        throw new Error('the record stays');
      },
    },
  });

  await expect(wake.removeVM('op-1', 'v_wake')).rejects.toThrow('the record stays');

  expect(wake.findSurvivor('op-1')).toBeUndefined();
});

test('it loads the memory of a fork into a VM launched in a jail after the jail is turned off', async () => {
  const ctx = setupTest(
    'launched',
    'launched',
    { kind: 'netns', netns: 'imp-dev-7', tap: 'tap0', hostIf: 'imp1' },
    { launchedUid: 100_001, current: null },
  );

  await ctx.run(
    'loadMemory',
    null,
    buildMockWakeParams({ fork: { sourceDiskPath: '/source/disk' } }),
  );

  expect(ctx.calls).toStrictEqual(['load']);
});

test('it fails the load of a wake whose lease another lease replaced since its launch', async () => {
  const ctx = setupTest('launched');

  ctx.recorded.isKept = false;

  await ctx.run('launch', null);

  ctx.held.lease = buildMockSlotLease({
    impId: 'imp-1',
    slot: 1,
    leaseId: 'lease-2',
    attachment: { kind: 'host-tap', tap: 'imp0' },
  });

  const loading = ctx.run('loadMemory', null);

  await expect(loading).rejects.toBeInstanceOf(LeaseLostError);

  expect(ctx.calls).toStrictEqual(['launch']);
});

test.each([
  { name: 'gone', lease: null },
  {
    name: 'another imp',
    lease: buildMockSlotLease({ impId: 'imp-2', slot: 1, leaseId: 'lease-1' }),
  },
] as const)(
  'it refuses to start the resume of a wake whose lease is $name, so the tag stays',
  async (row) => {
    const ctx = setupTest('loaded');

    ctx.held.lease = row.lease;

    await expect(ctx.start('resume')).rejects.toBeInstanceOf(LeaseLostError);
  },
);

test.each([
  { name: 'gone', lease: null },
  {
    name: 'another imp',
    lease: buildMockSlotLease({ impId: 'imp-2', slot: 1, leaseId: 'lease-1' }),
  },
] as const)('it refuses to resume a guest whose wake lease is $name', async (row) => {
  const ctx = setupTest('loaded');

  ctx.held.lease = row.lease;

  const resuming = ctx.run('resume', null);

  await expect(resuming).rejects.toBeInstanceOf(LeaseLostError);

  expect(ctx.calls).toStrictEqual([]);
});

test('it admits a recovered wake by its stored VM ID despite a different live wake of the same imp', async () => {
  const ctx = setupTest('loaded');

  ctx.granted.add('v_other');

  await ctx.run('resume', null, buildMockWakeParams({ vmId: 'v_cut' }));
  await ctx.run('resume', null, buildMockWakeParams({ vmId: 'v_other' }));

  expect(ctx.admitted).toStrictEqual(['v_cut']);
});

test('it marks the memory as used before it resumes the guest', async () => {
  const ctx = setupTest('loaded');

  await ctx.run('resume', null);

  expect(ctx.calls).toStrictEqual(['mark /artifacts/sl-1/mem', 'resume', 'limit imp-1']);
});

test('it leaves the memory of a boot template unmarked', async () => {
  const ctx = setupTest('loaded');

  await ctx.run('resume', null, buildMockTemplateWakeParams(), {
    definition: ctx.operation.templateDefinition,
  });

  expect(ctx.calls).toStrictEqual(['resume', 'limit imp-1']);
});

test('it starts the resume of a wake whose lease it still holds', async () => {
  const ctx = setupTest('loaded');

  await expect(ctx.start('resume')).resolves.toBeFunction();
});

test('it fails every step of a boot template restore that a restart cut, and asks none to resolve', () => {
  const ctx = setupTest('running');

  expect(
    ctx.operation.templateDefinition.steps.map((step) => ({
      name: step.name,
      onRestart: step.onRestart,
      resolve: step.resolve,
    })),
  ).toStrictEqual(
    ['launch', 'loadMemory', 'resume', 'waitForGuest', 'claimGuest'].map((name) => ({
      name,
      onRestart: 'fail',
      resolve: null,
    })),
  );
});

test.each([
  { name: 'jailed', jail: { uid: 900_000, gid: 900_000 } },
  { name: 'unjailed', jail: null },
])('it undoes the launch of a $name wake that a restart cut in one attempt', async (row) => {
  const ctx = setupTest('launched');
  const paths = buildTestVmPaths('/data', 'imp-1');

  const group = {
    record: {
      impId: 'imp-1',
      vmId: 'v_wake',
      jailUid: row.jail?.uid ?? null,
      vmm: { pid: 4242, startTicks: 7 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
      stage: 'launched' as const,
    },
    paths,
    pid: 4242,
    startTicks: 7,
  };

  const findGroup = () => (ctx.calls.includes('remove record') ? null : group);
  const findJail = () => row.jail;

  const setup = createVmCgroupSetup({
    cgroups: buildStubCpuCgroups().cgroups,
    findGroup,
    readProcessIdentity: () => 'owned',
    findJail,
  });

  const wake = ctx.createOperation({
    findGroup,
    findJail,
    setupLiveCgroup: setup.setupLiveCgroup,
    wake: buildStubWakeDependencies({
      limitGuestMemory: () =>
        Promise.reject(new Error('the stopped VM does not own the memory limit')),
    }),
  });

  const launch = wake.definition.steps.find((step) => step.name === 'launch');

  await launch?.undo?.({
    operationId: 'op-1',
    targetId: 'imp-1',
    params: buildMockWakeParams({ jailUid: row.jail?.uid ?? null }),
    undoRecord: null,
    signal: new AbortController().signal,
  });

  expect(ctx.calls).toStrictEqual(['stop v_wake', 'remove record']);
});

test('it ends the grant of an undone wake whose second launch failed before it left a VM', async () => {
  const ctx = setupTest('gone');

  const wake = ctx.createOperation({
    findGroup: () => null,
    setupCgroup: () => {
      throw new Error('no cgroup');
    },
  });

  ctx.granted.add('v_wake');

  const load = ctx.run('loadMemory', null, buildMockWakeParams(), { definition: wake.definition });

  await expect(load).rejects.toThrow('no cgroup');

  const launch = wake.definition.steps.find((step) => step.name === 'launch');

  await launch?.undo?.({
    operationId: 'op-1',
    targetId: 'imp-1',
    params: buildMockWakeParams(),
    undoRecord: null,
    signal: new AbortController().signal,
  });

  expect([...ctx.granted]).toStrictEqual([]);
});

test('it launches no boot template restore that lost its grant', async () => {
  const ctx = setupTest('gone');

  const launch = ctx.run('launch', null, buildMockTemplateWakeParams(), {
    definition: ctx.operation.templateDefinition,
  });

  await expect(launch).rejects.toThrow();

  expect(ctx.launchPlans).toStrictEqual([]);
});

test('it launches a boot template restore with its files read-only and a placeholder drive', async () => {
  const ctx = setupTest('gone', 'launched', {
    kind: 'netns',
    netns: 'imp-dev-7',
    tap: 'tap0',
    hostIf: 'imp1',
  });

  ctx.granted.add('v_wake');

  await ctx.run('launch', null, buildMockTemplateWakeParams(), {
    definition: ctx.operation.templateDefinition,
  });

  expect(ctx.launchPlans).toStrictEqual([
    {
      vmId: 'v_wake',
      impId: 'imp-1',
      firecrackerBin: 'firecracker',
      cgroup: null,
      jail: null,
      readOnlyFiles: [
        '/images/system.ext4',
        '/templates/shape-1/vmstate',
        '/templates/shape-1/mem',
      ],
      hasPageHandler: false,
      purpose: 'restore',
      netns: 'imp-dev-7',
      template: {
        placeholderPath: '/templates/shape-1/placeholder.ext4',
        memFile: '/templates/shape-1/mem',
      },
    },
  ]);
});

test('it loads a boot template onto the namespace tap and the imp socket, tracking no dirty pages', async () => {
  const ctx = setupTest('launched', 'launched', {
    kind: 'netns',
    netns: 'imp-dev-7',
    tap: 'tap0',
    hostIf: 'imp1',
  });

  await ctx.run('loadMemory', null, buildMockTemplateWakeParams(), {
    definition: ctx.operation.templateDefinition,
  });

  expect(ctx.loadPlans).toStrictEqual([
    {
      vmstate: '/templates/shape-1/vmstate',
      memFile: '/templates/shape-1/mem',
      tap: 'tap0',
      vsockPath: '/data/imps/imp-1/run/vsock.sock',
      hasDirtyTracking: false,
    },
  ]);
});

test('it launches nothing for a boot template restore that no pending disk waits for', async () => {
  const ctx = setupTest('gone', 'launched', {
    kind: 'netns',
    netns: 'imp-dev-7',
    tap: 'tap0',
    hostIf: 'imp1',
  });

  ctx.disk.isPending = false;

  const launching = ctx.run('launch', null, buildMockTemplateWakeParams(), {
    definition: ctx.operation.templateDefinition,
  });

  await expect(launching).rejects.toThrowWithMessage(
    Error,
    /no disk is pending for imp imp-1, so a restart cut its boot template restore/u,
  );

  expect(ctx.calls).toStrictEqual([]);
});
