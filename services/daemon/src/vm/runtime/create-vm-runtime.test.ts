import { expect, onTestFinished, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as setImmediatePromise } from 'node:timers/promises';
import { FRAME_TYPES, PingSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { runCommand } from '@impz/process-bun';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { STUB_AGENT_VERSION, buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { ignoreRejection, systemClock } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { LeaseLostError } from '../../core/life/leases/lease-lost-error';
import type { ReadLease } from '../../core/life/leases/read-step-lease';
import { createMemoryLoads } from '../../core/life/load/create-memory-loads';
import type { LoadCalls, MemoryLoads, WakeRequest } from '../../core/life/load/types';
import { UnusableMemoryError } from '../../core/life/load/unusable-memory-error';
import { createMemorySaves } from '../../core/life/sleep/create-memory-saves';
import type { MemorySaves } from '../../core/life/sleep/types';
import { createBoots } from '../../core/life/start/create-boots';
import type { Boots } from '../../core/life/start/types';
import { createVmDriver } from '../../drivers/vm/create-vm-driver';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { readImpByName } from '../../platform/db/list-imps';
import type { SlotLease } from '../../platform/db/slot-lease';
import { IMPD_USER } from '../../platform/process/impd-user';
import { readStartTicks, stopPid } from '../../platform/process/read-stat-fields';
import { buildMockSlotLease } from '../../test-utils/host-net/build-mock-slot-lease';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubJails } from '../../test-utils/vm/build-stub-jails';
import { buildStubSleepArtifacts } from '../../test-utils/vm/build-stub-sleep-artifacts';
import { buildStubWakeDependencies } from '../../test-utils/vm/build-stub-wake-dependencies';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createStubKsmExec } from '../../test-utils/vm/create-stub-ksm-exec';
import { createTestVmOperations } from '../../test-utils/vm/create-test-vm-operations';
import type { TestVmOperations } from '../../test-utils/vm/create-test-vm-operations';
import {
  buildStubFirecrackerArgv,
  startStubFirecracker,
} from '../../test-utils/vm/start-stub-firecracker';
import { startStubFirecrackerApi } from '../../test-utils/vm/start-stub-firecracker-api';
import { writeStubUffdStats } from '../../test-utils/vm/write-stub-uffd-stats';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import { createFirecrackerBackend } from '../backends/firecracker/create-firecracker-backend';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { buildJailerCommand } from '../backends/firecracker/create-jails';
import type { Jails } from '../backends/firecracker/create-jails';
import { createFirecrackerClient } from '../backends/firecracker/firecracker-client';
import {
  readGroupRecord,
  removeGroupRecord,
  writeGroupRecord,
} from '../backends/firecracker/group-record';
import { probeProcessAlive } from '../backends/firecracker/start-firecracker';
import type { VmOwner } from '../backends/firecracker/start-firecracker';
import { readHandlerState, startUffdHandler } from '../backends/firecracker/start-uffd-handler';
import { createVmRunner } from '../backends/firecracker/vm-runner';
import type { VmRunner, VmRunnerOptions } from '../backends/firecracker/vm-runner';
import type { Fallback } from '../imps-contract/types';
import { buildFirecrackerHandle, buildVmId } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { buildImpsDir, buildSnapshotPaths } from '../storage/build-imp-paths';
import { cloneMemoryFile } from '../storage/clone-memory-file';
import type { ImpVmPaths } from '../storage/vm-paths';
import { createVmRuntime } from './create-vm-runtime';
import type { VmRuntimeDeps } from './create-vm-runtime';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import type { WakeDependencies } from './types';
import type { RunningVm, VmRuntime } from './vm-runtime';
import { WakeParamsSchema } from './wake-params';

interface SetupOptions {
  readonly runner?: (
    findPaths: (impId: string) => ImpVmPaths,
    ownedByImpd: VmOwner,
  ) => Partial<VmRunner>;

  // what a wake's fresh boot does to the disk before it returns
  readonly onFreshBoot?: (findPaths: (impId: string) => ImpVmPaths) => void;
  readonly rows?: Awaited<ReturnType<VmRuntimeDeps['readImpRows']>>;
  readonly legacyPids?: ReadonlyMap<string, number>;
  readonly cgroups?: CpuCgroups;
  readonly operations?: TestVmOperations;
  readonly wake?: Partial<LoadCalls & WakeDependencies>;

  // what the placement's lease differs in from a host-tap lease of imp vm at slot 3
  readonly lease?: Partial<SlotLease>;
}

function setupTest(options: Readonly<SetupOptions> = {}) {
  const defaultRunner: VmRunner = {
    launch: () => Promise.reject(new Error('the runner call is not stubbed')),
    configureBoot: () => Promise.reject(new Error('the runner call is not stubbed')),
    loadMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    resume: () => Promise.reject(new Error('the runner call is not stubbed')),
    waitForGuest: () => Promise.reject(new Error('the runner call is not stubbed')),
    waitForParkedGuest: () => Promise.reject(new Error('the runner call is not stubbed')),
    checkMemory: () => {},
    copyMemoryBase: () => Promise.reject(new Error('the runner call is not stubbed')),
    pause: () => Promise.reject(new Error('the runner call is not stubbed')),
    writeMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    readDirtyTracking: () => Promise.reject(new Error('the runner call is not stubbed')),
    finishMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    setupMemoryFiles: () => Promise.reject(new Error('the runner call is not stubbed')),
    commitMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    describeFailure: () => ({ reason: 'stubbed', logTail: '' }),
    stopVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    releaseVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    removeJail: () => Promise.reject(new Error('the runner call is not stubbed')),
    removeOrphanJails: () => Promise.resolve([]),
    probeVmAlive: () => true,
    readVmStartTicks: () => 0,
    probeAgentReady: () => Promise.reject(new Error('the runner call is not stubbed')),
    readGuestUptimeMs: () => Promise.reject(new Error('the runner call is not stubbed')),
    growDrive: () => Promise.reject(new Error('the runner call is not stubbed')),
    readVmState: () => Promise.resolve('Running'),
    resumeVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    readPid: () => null,
    listVms: () => [],
    readVmOwner: () => ({ uid: IMPD_USER.uid, cgroup: null }),
    finishWake: () => Promise.reject(new Error('the runner call is not stubbed')),
    reidentifyGuest: () => Promise.reject(new Error('the runner call is not stubbed')),
    createTemplateVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    claimParkedGuest: () => Promise.reject(new Error('the runner call is not stubbed')),
    readGuestMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    requestPluggedMib: () => Promise.reject(new Error('the runner call is not stubbed')),
    adoptVm: () => null,
    watchUffdHandler: () => {},
  };

  const dataDir = mkdtempSync(join(tmpdir(), 'imp-vm-runtime-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  mkdirSync(buildImpsDir(dataDir), { recursive: true });

  const findPaths = (impId: string) => buildTestVmPaths(dataDir, impId);
  const groups = createGroupIndex(dataDir);
  const limits: string[] = [];

  // a cgroup that the stub's spawned VM can write its pid to
  const baseCgroups = options.cgroups ?? buildStubCpuCgroups().cgroups;

  const cgroups: CpuCgroups = {
    ...baseCgroups,
    setup: (impId, cpu, memoryMib) => {
      const made = baseCgroups.setup(impId, cpu, memoryMib);

      return (
        made && {
          ...made,
          procsPath: '/dev/null',
          liftLimit: () => {
            limits.push('lifted');
            made.liftLimit();
          },
          applyLimit: () => {
            limits.push('applied');
            made.applyLimit();
          },
          liftMemoryLimit: () => {
            limits.push('memory lifted');
            made.liftMemoryLimit();
          },
        }
      );
    },
  };

  const hostIdentity = buildMockHostIdentity({ firecrackerVersion: 'v1.20.0' });
  const freshBoots: Fallback[] = [];

  const freshVm: RunningVm = {
    handle: buildFirecrackerHandle('v_fresh'),
    hugePages: 'None',
    firecrackerVersion: 'v1',
    agentVersion: '0.1.0',
    timings: {},
    guestSteps: {},
    identityReset: 'ok',
    bootId: undefined,
  };

  const testOperations = createTestVmOperations();

  // the leases that the runtime's steps read, by lease ID
  const lease = buildMockSlotLease({
    slot: 3,
    impId: 'vm',
    leaseId: 'lease-vm',
    attachment: { kind: 'host-tap', tap: 'imp3' },
    ...options.lease,
  });

  const leases = new Map<string, SlotLease>([[lease.leaseId, lease]]);
  const seededImps = new Set<string>();

  // a test sets the error that every read of a lease then fails with
  const leaseRead: { failure: Error | null } = { failure: null };
  const ends: Parameters<WakeDependencies['writeVmEnd']>[0][] = [];

  const startGuest = async (stack: AsyncDisposableStack) => {
    const directory = dataDir;
    const taintPath = join(directory, 'tainted');

    writeFileSync(taintPath, '0');

    const ctx = await startTestImpd(stack, {
      kernelFiles: {
        taintPath,
        bootIdPath: join(directory, 'boot'),
        kmsgPath: join(directory, 'kmsg'),
        pidNamespacePath: join(directory, 'pid'),
      },
    });

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'dev' });

    return Object.assign(ctx, { taintPath });
  };

  const readLease: ReadLease = (by) =>
    leaseRead.failure === null
      ? Promise.resolve(
          [...leases.values()].find((held) =>
            'leaseId' in by ? held.leaseId === by.leaseId : held.slot === by.slot,
          ) ?? null,
        )
      : Promise.reject(leaseRead.failure);

  const wake = buildStubWakeDependencies({
    writeVmEnd: (end) => {
      ends.push(end);

      return Promise.resolve(false);
    },
    ...options.wake,
  });

  // the runtime with the boots, the loads and the saves that the core runs over it, on one runner
  const createRuntimeFor = (
    runner: VmRunner,
  ): VmRuntime &
    Pick<Boots, 'bootVM'> &
    Pick<MemoryLoads, 'wakeVM'> &
    Pick<MemorySaves, 'sleepVM'> => {
    const operations = options.operations ?? testOperations;
    const built: { vms?: VmRuntime; runner?: ReturnType<TestVmOperations['createRunner']> } = {};

    const findRuntime = () => {
      invariant(built.vms);

      return built.vms;
    };

    const findRunner = () => {
      invariant(built.runner);

      return built.runner;
    };

    const loads = createMemoryLoads({
      findRuntime,
      findRunner,
      findCalls: () => wake,
      readLease,
      openLease: () => Promise.reject(new Error('these loads open no lease')),
      closeLease: () => Promise.reject(new Error('these loads close no lease')),
      readOperation: operations.readOperation,
      now: operations.now,
    });

    const boots = createBoots({
      findVMs: () => findRuntime().boots,
      findRunner,
      findAddress: (slot) =>
        deriveSlotAddress(slot, {
          subnet: { network: 0x0a_42_00_00, prefixLength: 16 },
          portBase: 20_000,
          prefix6: null,
        }),
      readLease,
      readOperation: operations.readOperation,
      hasGrant: () => true,
      admitRecovered: () => Promise.resolve(),
    });

    const storage = {
      openStage: () => Promise.reject(new Error('this runtime stages no sleep')),
      openPart: (key: string) => Promise.resolve(key),

      // a sleep stages in the imp's snapshot folder, so the clone lands where the test reads
      cloneMemory: (from: string, to: string) => {
        const snapshotDir = findPaths(dirname(to)).snapshotDir;

        return cloneMemoryFile(from, join(snapshotDir, 'mem'), runCommand);
      },
      removeArtifact: () => Promise.resolve(),
      renameArtifact: () => Promise.reject(new Error('this runtime publishes no memory')),
    };

    const saves = createMemorySaves({
      findRuntime,
      findRunner,
      findCalls: () => wake,
      prepareSleepRows: undefined,
      storage,
      artifacts: buildStubSleepArtifacts(),
      readOperation: operations.readOperation,
      now: operations.now,
    });

    built.runner = operations.createRunner([
      ...saves.definitions,
      ...boots.definitions,
      ...loads.definitions,
    ]);

    built.vms = createVmRuntime({
      createDriver: (deps) =>
        createVmDriver(deps, () => Promise.reject(new Error('this test builds no template'))),
      clock: systemClock,
      runner,
      backend: createFirecrackerBackend(hostIdentity),
      groups,
      cgroups,
      firecrackerBin: 'firecracker',
      isJailed: true,
      dataDir,
      findPaths,
      storage,
      readImpRows: () => Promise.resolve(options.rows ?? new Map()),
      readLegacyPids: () => Promise.resolve(options.legacyPids ?? new Map()),
      stateWaitMs: 300,
      hasMemoryCapture: false,
      wake,
    });

    // a wake commits its imp's row, so the imp that it names exists and sleeps
    const wakeVM: MemoryLoads['wakeVM'] = async (request) => {
      if (options.operations === undefined && !seededImps.has(request.impId)) {
        seededImps.add(request.impId);

        await testOperations.seedSleepingImp(request.impId);
      }

      return loads.wakeVM(request);
    };

    return { ...built.vms, bootVM: boots.bootVM, wakeVM, sleepVM: saves.sleepVM };
  };

  const runtime = createRuntimeFor({
    ...defaultRunner,
    ...(options.runner ?? (() => ({})))(findPaths, { uid: IMPD_USER.uid, cgroup: null }),
  });

  // the runtime over the runner that the real code builds, with the jails and options a test gives
  const createRuntime = (jails: Jails, runnerOptions: Partial<VmRunnerOptions>) =>
    createRuntimeFor(
      createVmRunner(jails, {
        readFile: readFileSync,
        groups,
        ...runnerOptions,
        fetch,
        run: runnerOptions.run ?? runCommand,
        spawn: runnerOptions.spawn ?? Bun.spawn,
      }),
    );

  const createImpDir = (impId: string) => {
    const paths = findPaths(impId);

    mkdirSync(paths.runDir, { recursive: true });
    writeFileSync(paths.disk, '');

    return paths;
  };

  // the group record that a VM impd started leaves in the run directory of its imp
  const writeGroup = (
    impId: string,
    vmId: string,
    vmmPid: number | null,
    jailUid: number | null,
  ) => {
    const paths = findPaths(impId);

    mkdirSync(paths.runDir, { recursive: true });

    writeGroupRecord(paths, {
      impId,
      vmId,
      jailUid,
      vmm: vmmPid === null ? null : { pid: vmmPid, startTicks: 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });

    return buildFirecrackerHandle(vmId);
  };

  // the group of a VM that a test started apart from the runtime, which the runtime sleeps or stops
  const writeLiveGroup = (impId: string, vmmPid: number) => {
    const paths = findPaths(impId);

    mkdirSync(paths.runDir, { recursive: true });

    const record = {
      impId,
      vmId: `v_${String(vmmPid)}`,
      jailUid: 900_000,
      vmm: { pid: vmmPid, startTicks: readStartTicks(vmmPid) ?? 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    };

    writeGroupRecord(paths, record);

    return buildFirecrackerHandle(record.vmId);
  };

  // the drive that a memory reopens, which is present
  const drivePath = join(dataDir, 'system.squashfs');

  writeFileSync(drivePath, '');

  const hostMemory = createFirecrackerBackend(hostIdentity).readHostIdentity();

  const placement = {
    impId: 'vm',
    slot: 3,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: 900_000,
  };

  const memory = { ...hostMemory, systemDrivePath: drivePath };

  const memories = {
    none: undefined,
    compatible: memory,
    incompatible: { ...memory, vmmVersion: 'v0.0.1' },
  } as const;

  // a stub VM that boots and sleeps, so a wake has a memory on disk
  const sleepVM = async () => {
    const paths = createImpDir('vm');

    const booted = await runtime.bootVM(
      {
        vmId: buildVmId(),
        ...placement,
        arch: 'x86_64',
        kernelPath: '/data/system/vmlinux',
        systemDrivePath: '/data/system/drives/system.squashfs',
        hostname: 'dev',
        vcpus: 1,
        maxMemoryMib: 512,
        dns: ['1.1.1.1'],
        isIdentityReset: false,
      },
      lease,
    );

    await runtime.sleepVM(booted.handle, { ...placement, target: paths });

    return paths;
  };

  // a wake of a memory that the host can load, which fails in place of booting fresh unless a test
  // says otherwise
  const buildWake = (overrides: Partial<WakeRequest> = {}): WakeRequest => ({
    vmId: buildVmId(),
    ...placement,
    setUpLease: () => Promise.resolve(lease),
    readOnlyFiles: [],
    memory,
    memoryFiles: {
      artifactId: 'sl-1',
      vmstate: findPaths(placement.impId).vmstate,
      memFile: findPaths(placement.impId).memFile,
    },
    onUnusableMemory: 'fail',
    claim: null,
    expectedAgentVersion: undefined,

    // the fresh boot that a wake falls back to, which records the fallback it was given
    bootFresh: (fallback) => {
      freshBoots.push(fallback);
      options.onFreshBoot?.(findPaths);

      return Promise.resolve(freshVm);
    },
    ...overrides,
  });

  return {
    ends,
    startGuest,
    runtime,
    lease,
    leases,
    leaseRead,
    buildWake,
    memories,
    freshBoots,
    freshVm,
    sleepVM,
    hostIdentity,
    writeGroup,
    writeLiveGroup,
    createRuntime,
    createImpDir,
    findPaths,
    limits,
    groups,
    directoryPath: dataDir,
    logPath: join(dataDir, 'calls.log'),
    placement,
    ownedByImpd: { uid: IMPD_USER.uid, cgroup: null },
  };
}

test('#stopVm stops every process on the socket of the group, then removes the jail', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid, _paths, isGraceful) => {
        calls.push(`stop ${String(pid)} ${String(isGraceful)}`);

        return Promise.resolve();
      },
      removeJail: () => {
        calls.push('remove jail');

        return Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(calls).toStrictEqual(['stop 20 false', 'stop 10 false', 'remove jail']);
});

test('#stopVm throws VmSurvivedError and keeps the jail when a process survives', async () => {
  const removals: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      stopVm: (pid) => Promise.reject(new VmSurvivedError(pid)),
      removeJail: (paths) => {
        removals.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);
  const outcome = ctx.runtime.stopVm(handle, { isGraceful: true });

  await expect(outcome).rejects.toThrowWithMessage(
    VmSurvivedError,
    'firecracker 10 survived SIGKILL',
  );

  expect(removals).toStrictEqual([]);
});

test('#stopVm stops the VM of the record when a stray survives, and keeps the jail', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid) => {
        calls.push(`stop ${String(pid)}`);

        return pid === 20 ? Promise.reject(new VmSurvivedError(pid)) : Promise.resolve();
      },
      removeJail: () => {
        calls.push('remove jail');

        return Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);
  const outcome = ctx.runtime.stopVm(handle, { isGraceful: false });

  await expect(outcome).rejects.toThrowWithMessage(
    VmSurvivedError,
    'firecracker 20 survived SIGKILL',
  );

  expect({
    calls,
    vmId: readGroupRecord(ctx.findPaths('dev'))?.vmId,
  }).toStrictEqual({ calls: ['stop 20', 'stop 10'], vmId: 'v_one' });
});

test('#stopVm leaves a live process alone when another jail owns it', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      readVmOwner: () => ({ uid: 900_002, cgroup: '/imps/other' }),
      stopVm: (pid) => {
        calls.push(`stop ${String(pid)}`);

        return Promise.resolve();
      },
      releaseVm: () => {
        calls.push('release');

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, 900_001);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(calls).toStrictEqual(['release']);
});

test('#stopVm does nothing for a VM that no record names', async () => {
  const ctx = setupTest({ runner: () => ({}) });

  await ctx.runtime.stopVm(buildFirecrackerHandle('v_unknown'), { isGraceful: false });

  await expect(ctx.runtime.probeVm(buildFirecrackerHandle('v_unknown'))).resolves.toBeFalse();
});

test.each([
  { startTicks: 31, matches: true },
  { startTicks: 32, matches: false },
])(
  'it links adoption to the earlier process only with matching start ticks ($startTicks)',
  async (row) => {
    const ctx = setupTest({
      runner: (findPaths, owner) => ({
        listVms: () => [{ pid: 70, apiSocket: findPaths('elm').apiSocket, owner }],
        readVmStartTicks: () => 31,
        adoptVm: (paths, pid) => {
          writeGroupRecord(paths, {
            impId: 'elm',
            vmId: 'v_adopted',
            apiSocket: paths.apiSocket,
            vmm: { pid, startTicks: row.startTicks },
            jailUid: null,
            jailer: null,
            pageHandler: null,
          });

          return buildFirecrackerHandle('v_adopted');
        },
      }),
    });

    const paths = ctx.createImpDir('elm');

    const [before] = await ctx.runtime.listMemoryVMs();

    invariant(before);

    expect(readGroupRecord(paths)).toBeNull();
    expect(before.impID).toBeNull();

    const [adopted] = await ctx.runtime.adoptVms();

    expect(adopted?.handle.vmId).toBe('v_adopted');

    const previous = row.matches ? before.vmID : undefined;

    expect(adopted?.previousVMID).toBe(previous);
  },
);

test('#adoptVms returns the group of a VM whose imp row never committed', async () => {
  const adopted: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('lost').apiSocket, owner: ownedByImpd }],
      adoptVm: (paths, pid) => {
        adopted.push(`${paths.impId} ${String(pid)}`);

        return buildFirecrackerHandle('v_lost');
      },
    }),
  });

  ctx.writeGroup('lost', 'v_lost', 10, null);

  const vms = await ctx.runtime.adoptVms();

  expect({ vms, adopted }).toStrictEqual({
    vms: [
      {
        handle: buildFirecrackerHandle('v_lost'),
        impId: 'lost',
        phase: 'running',
        hasStrays: false,
        hasLiveStrays: false,
        isNamedByLegacyRow: false,
        resume: expect.toBeFunction(),
        adoptCgroup: expect.toBeFunction(),
        wake: expect.toBeFunction(),
      },
    ],
    adopted: ['lost 10'],
  });
});

test('#adoptVms marks a VM as named by the legacy row only when the kept pid is its own', async () => {
  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('named').apiSocket, owner: ownedByImpd },
        { pid: 11, apiSocket: findPaths('other').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: (paths) => buildFirecrackerHandle(`v_${paths.impId}`),
    }),
    legacyPids: new Map([
      ['named', 10],
      ['other', 99],
    ]),
  });

  ctx.writeGroup('named', 'v_named', 10, null);
  ctx.writeGroup('other', 'v_other', 11, null);

  const vms = await ctx.runtime.adoptVms();

  expect(
    vms
      .map((vm) => [vm.impId, vm.isNamedByLegacyRow] as const)
      .toSorted((left, right) => left[0].localeCompare(right[0])),
  ).toStrictEqual([
    ['named', true],
    ['other', false],
  ]);
});

test('#adoptVms refuses a group whose process the jail uid shows to be another imp', async () => {
  const adopted: string[] = [];

  const ctx = setupTest({
    runner: (findPaths) => ({
      listVms: () => [
        {
          pid: 10,
          apiSocket: findPaths('dev').apiSocket,
          owner: { uid: 900_002, cgroup: '/imps/other' },
        },
      ],
      adoptVm: (paths) => {
        adopted.push(paths.impId);

        return null;
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, 900_001);

  const vms = await ctx.runtime.adoptVms();

  expect({ vms, adopted }).toStrictEqual({ vms: [], adopted: [] });
});

test('#adoptVms proves a VM that an older impd started by the jail uid of its row', async () => {
  const jailUids: (number | null)[] = [];

  const ctx = setupTest({
    runner: (findPaths) => ({
      listVms: () => [
        {
          pid: 10,
          apiSocket: findPaths('dev').apiSocket,
          owner: { uid: 900_001, cgroup: '/init' },
        },
      ],
      adoptVm: (_paths, _pid, jailUid) => {
        jailUids.push(jailUid);

        return buildFirecrackerHandle('v_new');
      },
    }),
    rows: new Map([['dev', { name: 'dev', jailUid: 900_001 }]]),
  });

  mkdirSync(ctx.findPaths('dev').runDir, { recursive: true });

  const vms = await ctx.runtime.adoptVms();

  expect(vms.map((vm) => vm.handle)).toStrictEqual([buildFirecrackerHandle('v_new')]);
  expect(jailUids).toStrictEqual([900_001]);
});

test('#adoptVms leaves a paused VM paused until its resume is called', async () => {
  const resumed: number[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: (pid) => {
        resumed.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  const adoptedResumes = [...resumed];

  const after = await vm.resume();

  expect({ phase: vm.phase, adoptedResumes, after, resumed }).toStrictEqual({
    phase: 'paused',
    adoptedResumes: [],
    after: 'running',
    resumed: [10],
  });
});

test('#adoptVms reports a paused phase when the resume of its VM fails', async () => {
  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: () => Promise.reject(new Error('resume failed')),
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  const phase = await vm.resume();

  expect(phase).toBe('paused');
});

test('#adoptVms returns a VM whose imp has no row and no directory, found in the process scan', async () => {
  const adopted: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 30, apiSocket: findPaths('ghost').apiSocket, owner: ownedByImpd }],
      adoptVm: (paths) => {
        adopted.push(paths.impId);

        return buildFirecrackerHandle('v_ghost');
      },
    }),
  });

  const vms = await ctx.runtime.adoptVms();

  expect({ impIds: vms.map((vm) => vm.impId), adopted }).toStrictEqual({
    impIds: ['ghost'],
    adopted: ['ghost'],
  });
});

test('#stopVm stops a stray without its page handler, and the VM of the record with it', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid, _paths, _isGraceful, isStray = false) => {
        calls.push(`stop ${String(pid)} stray=${String(isStray)}`);

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(calls).toStrictEqual(['stop 20 stray=true', 'stop 10 stray=false']);
});

test('#removeJail removes the jail of an imp that has no group', async () => {
  const removals: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      removeJail: (paths) => {
        removals.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  await ctx.runtime.removeJail('dev');

  expect(removals).toStrictEqual(['dev']);
});

test('#adoptVms stops the VMs of the socket that the record does not name', async () => {
  const stopped: number[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      stopVm: (pid) => {
        stopped.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const vms = await ctx.runtime.adoptVms();

  expect({
    adopted: vms.map((vm) => ({
      hasStrays: vm.hasStrays,
      hasLiveStrays: vm.hasLiveStrays,
    })),
    stopped,
  }).toStrictEqual({
    adopted: [{ hasStrays: true, hasLiveStrays: false }],
    stopped: [20],
  });
});

test('#adoptVms does not resume a paused VM that shares its socket with another', async () => {
  const resumed: number[] = [];
  const queries: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => {
        queries.push('read');

        return Promise.resolve('Paused');
      },
      stopVm: (pid) => (pid === 20 ? Promise.reject(new Error('stop failed')) : Promise.resolve()),
      resumeVm: (pid) => {
        resumed.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const record = readGroupRecord(ctx.findPaths('dev'));

  invariant(record);

  ctx.groups.write(ctx.findPaths('dev'), { ...record, stage: 'paused' });

  const vms = await ctx.runtime.adoptVms();

  expect({
    queries,
    phases: vms.map((vm) => vm.phase),
    hasStrays: vms.map((vm) => vm.hasStrays),
    hasLiveStrays: vms.map((vm) => vm.hasLiveStrays),
    resumed,
  }).toStrictEqual({
    phases: ['paused'],
    queries: [],
    hasStrays: [true],
    hasLiveStrays: [true],
    resumed: [],
  });
});

test('#adoptVms removes the jail of an imp that has no row, though its directory remains', async () => {
  const swept: (readonly string[])[] = [];

  const ctx = setupTest({
    runner: () => ({
      removeOrphanJails: (impIds) => {
        swept.push([...impIds]);

        return Promise.resolve([]);
      },
    }),
    rows: new Map([['kept', { name: 'kept', jailUid: null }]]),
  });

  mkdirSync(ctx.findPaths('kept').runDir, { recursive: true });
  mkdirSync(ctx.findPaths('leftover').runDir, { recursive: true });

  await ctx.runtime.adoptVms();

  expect(swept).toStrictEqual([['kept']]);
});

test('#adoptVms removes the jail and the record of a group that no process serves', async () => {
  const removed: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      removeJail: (paths) => {
        removed.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('gone', 'v_gone', null, null);

  const vms = await ctx.runtime.adoptVms();

  expect({ vms, removed, record: readGroupRecord(ctx.findPaths('gone')) }).toStrictEqual({
    vms: [],
    removed: ['gone'],
    record: null,
  });
});

test('#adoptVms keeps the record of a group that no process serves while its jail stays', async () => {
  const ctx = setupTest({
    runner: () => ({ removeJail: () => Promise.reject(new Error('jail busy')) }),
  });

  ctx.writeGroup('gone', 'v_gone', null, null);

  await ctx.runtime.adoptVms();

  expect(readGroupRecord(ctx.findPaths('gone'))).not.toBeNull();
});

test('#stopVm keeps the group until the jail is gone, so a retry removes the jail again', async () => {
  let removals = 0;

  const ctx = setupTest({
    runner: () => ({
      releaseVm: () => Promise.resolve(),
      removeJail: () => {
        removals += 1;

        return removals === 1 ? Promise.reject(new Error('jail busy')) : Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', null, null);

  const [first] = await Promise.allSettled([ctx.runtime.stopVm(handle, { isGraceful: false })]);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect({ first: first.status, removals }).toStrictEqual({ first: 'rejected', removals: 2 });
});

test('#stopVm removes the group record once the jail is gone', async () => {
  const ctx = setupTest({
    runner: () => ({ releaseVm: () => Promise.resolve(), removeJail: () => Promise.resolve() }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', null, null);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(readGroupRecord(ctx.findPaths('dev'))).toBeNull();
});

test('#stopVm and #probeVm treat a process that took the pid of the VM as no VM', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      readVmStartTicks: () => 777,
      stopVm: () => {
        calls.push('stop');

        return Promise.resolve();
      },
      releaseVm: () => {
        calls.push('release');

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  const isAlive = await ctx.runtime.probeVm(handle);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect({ isAlive, calls }).toStrictEqual({ isAlive: false, calls: ['release'] });
});

test('#probeVmGone keeps the VM charge when its record is missing but its socket has a process', async () => {
  let pid = 0;

  const ctx = setupTest({
    runner: (findPaths, owner) => ({
      listVms: () => [{ pid, owner, apiSocket: findPaths('vm').apiSocket }],
    }),
  });

  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  pid = vm.pid;

  const handle = buildFirecrackerHandle('v_missing');

  const phase = await ctx.runtime.readVmPhase(handle);

  const isGone = ctx.runtime.probeVmGone('vm', handle.vmId);

  expect({ phase, isGone, isAlive: probeProcessAlive(vm.pid, paths.apiSocket) }).toStrictEqual({
    phase: 'gone',
    isGone: false,
    isAlive: true,
  });
});

test.each([
  {
    name: 'runs in the cgroup of the other imp',
    owner: { uid: 900_002, cgroup: '/imps/other' },
    isGone: true,
  },
  {
    name: 'runs as impd outside the cgroup of any imp',
    owner: { uid: IMPD_USER.uid, cgroup: '/' },
    isGone: true,
  },
  {
    name: 'runs in the cgroup of this imp',
    owner: { uid: 900_000, cgroup: '/imps/vm' },
    isGone: false,
  },
  {
    name: 'has a jailed owner and no cgroup to name its imp',
    owner: { uid: 900_000, cgroup: '/' },
    isGone: false,
  },
  { name: 'has an owner that cannot be read', owner: { uid: null, cgroup: null }, isGone: false },
])(
  '#probeVmGone and #probeDiskFree answer $isGone while a stray on the socket of another imp $name',
  (row) => {
    const ctx = setupTest({
      runner: (findPaths) => ({
        listVms: () => [{ pid: 4242, owner: row.owner, apiSocket: findPaths('other').apiSocket }],
        readVmStartTicks: () => 7,
      }),
    });

    ctx.createImpDir('vm');

    expect({
      isVmGone: ctx.runtime.probeVmGone('vm', 'v_exited'),
      isDiskFree: ctx.runtime.probeDiskFree('vm'),
    }).toStrictEqual({ isVmGone: row.isGone, isDiskFree: row.isGone });
  },
);

test('#setupCgroup throws NoJailCgroupError when a jailed imp can have no cgroup', () => {
  const ctx = setupTest({
    runner: () => ({}),
    cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups,
  });

  expect(() => {
    ctx.runtime.setupCgroup({
      impId: 'dev',
      slot: 1,
      cpu: { limit: null, weight: 100 },
      memoryMib: 512,
      jailUid: 900_001,
    });
  }).toThrow(NoJailCgroupError);
});

test('#wakeVM takes the cgroup that #setupCgroup made, and makes none of its own', async () => {
  const stub = buildStubCpuCgroups();
  const procsPaths: (string | undefined)[] = [];

  const ctx = setupTest({
    lease: { impId: 'dev', slot: 1 },
    runner: () => ({
      launch: (plan) => {
        procsPaths.push(plan.cgroup?.procsPath);

        return Promise.reject(new Error('stop here'));
      },
    }),
    cgroups: stub.cgroups,
    wake: { hasGrant: () => true },
  });

  const placement = {
    impId: 'dev',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
  };

  ctx.runtime.setupCgroup(placement);

  const [woken] = await Promise.allSettled([ctx.runtime.wakeVM(ctx.buildWake({ ...placement }))]);

  expect({ woken: woken.status, setups: stub.calls, procsPaths }).toStrictEqual({
    woken: 'rejected',
    setups: ['setup dev null/100', 'lift dev', 'limit dev'],
    procsPaths: ['/dev/null'],
  });
});

test('#traits describe the firecracker backend', () => {
  const ctx = setupTest({ runner: () => ({}) });

  expect(ctx.runtime.traits).toStrictEqual({
    vmm: 'firecracker',
    hasDiffMemory: true,
    hasHugePages: true,
    hasJail: true,
    hasMemoryCapture: false,
    isRestoreStrict: false,
  });
});

test('#adoptVms wakes a paused VM only after admission has admitted it', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: () => {
        calls.push('resume');

        return Promise.resolve();
      },
      finishWake: () => {
        calls.push('agent wait');

        return Promise.resolve({ agentVersion: '1.0.0', firecrackerVersion: 'v1.17.0' });
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  await vm.wake(() => {
    calls.push('admit');

    return Promise.resolve();
  });

  expect(calls).toStrictEqual(['admit', 'resume', 'agent wait']);
});

test('#adoptVms leaves a paused VM paused when admission refuses its RAM', async () => {
  const resumed: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: () => {
        resumed.push('resume');

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  const woken = vm.wake(() => Promise.reject(new Error('no room')));

  await expect(woken).rejects.toThrowWithMessage(Error, 'no room');

  expect(resumed).toStrictEqual([]);
});

test('#dialAgent rejects a connection to a VM that no record names', async () => {
  const ctx = setupTest({ runner: () => ({}) });

  await expect(
    ctx.runtime.dialAgent(buildFirecrackerHandle('v_unknown')).connect(1024),
  ).rejects.toThrowWithMessage(Error, 'no VM v_unknown is known');
});

test('#sleepVM leaves cgroup limits alone when another process shares the live VM cgroup', async () => {
  const stub = buildStubCpuCgroups();
  const ctx = setupTest({ cgroups: { ...stub.cgroups, probeExclusive: () => false } });
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const runtime = ctx.createRuntime(buildStubJails().jails, {});

  await expect(
    runtime.sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths }),
  ).rejects.toThrow('does not exclusively own');

  expect(stub.calls).toStrictEqual([]);
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVM rechecks cgroup ownership after preparing the live VM', async () => {
  const stub = buildStubCpuCgroups();
  let isShared = false;

  const ctx = setupTest({
    cgroups: {
      ...stub.cgroups,
      setup: (impID, cpu, memoryMib) => {
        isShared = true;

        return stub.cgroups.setup(impID, cpu, memoryMib);
      },
      probeExclusive: () => !isShared,
    },
  });

  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const runtime = ctx.createRuntime(buildStubJails().jails, {});

  await expect(
    runtime.sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
    }),
  ).rejects.toThrow();

  expect(ctx.limits).toStrictEqual([]);
});

test('#sleepVM resumes a VM whose pause fails and leaves it running, its limit back', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm {"state":"Paused"}'],
    isLoggingBodies: true,
  });

  const sleeping = ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  await expect(sleeping).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    'GET /',
    'PATCH /vm {"state":"Resumed"}',
    'GET /',
  ]);

  expect(ctx.limits).toStrictEqual(['lifted', 'memory lifted', 'applied']);
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVM kills a VM whose pause and resume both fail', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  await expect(
    ctx
      .createRuntime(buildStubJails().jails, {})
      .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths }),
  ).rejects.toThrow('refused PATCH /vm');

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
});

test('#sleepVM writes only the pages a woken VM dirtied, over a copy of the memory file it woke from', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}${'c'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aBc', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(
    `${'a'.repeat(4096)}${'B'.repeat(4096)}${'c'.repeat(4096)}`,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);

  expect(timings).toContainKey('copyBase');
});

test('#sleepVM takes a full snapshot of a VM that does not track its dirty pages, though a memory file is there to copy', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: false },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Full","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);

  expect(timings).not.toContainKey('copyBase');
});

test('#sleepVM takes a full snapshot of a VM that does not track its dirty pages', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [], isTrackingDirtyPages: false },
  });

  await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Full","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);
});

test('#sleepVM takes a full snapshot of a woken VM whose memory file cannot be copied', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Full"');
  expect(timings).toContainKey('copyBaseFailed');
});

test('#sleepVM removes the memory file a woken VM woke from when its snapshot fails, and leaves the VM running', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PUT /snapshot/create'],
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const sleeping = ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  await expect(sleeping).rejects.toThrow('refused PUT /snapshot/create');

  expect(existsSync(paths.memFile)).toBeFalse();
  expect(existsSync(paths.memFile)).toBeFalse();
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVM removes the memory file a VM woke from when a full snapshot fails after its machine config did not answer', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['GET /machine-config', 'PUT /snapshot/create'],
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const sleeping = ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  await expect(sleeping).rejects.toThrow('refused PUT /snapshot/create');

  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Full"');
  expect(existsSync(paths.memFile)).toBeFalse();
});

test('#bootVM returns the steps the guest reports for its boot', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const starting = ctx.createRuntime(buildStubJails({ argv }).jails, {}).bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await waitFor(() => {
    expect(existsSync(paths.apiSocket)).toBeTrue();
  });

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(pid);
  });

  await startStubAgent(paths.vsockSocket, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
        ok: true,
        version: '0.1.0',
        bootSteps: [
          { name: 'world', ms: 9 },
          { name: 'mount', ms: 35 },
          { name: 'ready', ms: 1 },
        ],
      }),
    );
  });

  const vm = await starting;

  expect(vm.guestSteps).toStrictEqual({ world: 9, mount: 35, ready: 1 });
});

test('#bootVM fails a boot whose Firecracker API refuses every call, and leaves no rejection unhandled', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });
  const unhandled: unknown[] = [];

  const recordUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  process.on('unhandledRejection', recordUnhandled);

  onTestFinished(() => {
    process.off('unhandledRejection', recordUnhandled);
  });

  const apiSocket = join(ctx.directoryPath, 'refusing.sock');

  // the version read waits on its connection until the setup has failed,
  // then fails when the connection drops
  const api = startStubFirecrackerApi(apiSocket, {
    answers: {
      'PUT /boot-source': { status: 400, body: { fault_message: 'Invalid kernel path' } },
    },
    held: ['GET /version'],
  });

  const runner = ctx.createRuntime(buildStubJails({ argv }).jails, {
    createClient: (_, timeouts) => createFirecrackerClient(fetch, apiSocket, timeouts),
  });

  const starting = runner.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await expect(starting).rejects.toBeInstanceOf(Error);

  await api.cut();

  // Bun reports an unhandled rejection once the microtask queue drains,
  // so one macrotask turn after the reject is enough to see it
  await setImmediatePromise();

  expect(unhandled).toStrictEqual([]);
});

test('#bootVM returns a handle that names the VM in its group record', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const starting = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      groups: createGroupIndex(ctx.directoryPath),
    })
    .bootVM(
      {
        vmId: buildVmId(),
        ...ctx.placement,
        arch: 'x86_64',
        kernelPath: '/data/system/vmlinux',
        systemDrivePath: '/data/system/drives/system.squashfs',
        hostname: 'dev',
        vcpus: 1,
        memoryMib: 256,
        maxMemoryMib: 256,
        dns: ['1.1.1.1'],
        isIdentityReset: false,
      },
      ctx.lease,
    );

  await waitFor(() => {
    expect(existsSync(paths.apiSocket)).toBeTrue();
  });

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(pid);
  });

  await startStubAgent(paths.vsockSocket, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, version: '0.1.0' }),
    );
  });

  const vm = await starting;

  expect(vm.handle).toStrictEqual({ vmm: 'firecracker', vmId: expect.stringMatching(/^v_/v) });

  expect(readGroupRecord(paths)).toStrictEqual({
    impId: 'vm',
    vmId: vm.handle.vmId,
    jailUid: 900_000,
    vmm: { pid, startTicks: expect.toBePositive() },
    jailer: { id: 'vm' },
    pageHandler: null,
    apiSocket: paths.apiSocket,
    stage: 'started',
    launchedAtMs: expect.any(Number),
  });
});

test('#wakeVM releases the mounts of a jail prepare that fails partway, and restores the limit', async () => {
  const ctx = setupTest({ wake: { hasGrant: () => true } });

  ctx.createImpDir('vm');

  const stub = buildStubJails({
    onNote: (note) => {
      ctx.limits.push(note);
    },
  });

  stub.refusePrepare(new Error('mount --rbind: no space'));

  await expect(
    ctx.createRuntime(stub.jails, {}).wakeVM(ctx.buildWake()),
  ).rejects.toThrowWithMessage(Error, 'mount --rbind: no space');

  expect(ctx.limits).toStrictEqual([
    'lifted',
    'prepare vm late=false disk=true',
    'release vm',
    'applied',
  ]);

  expect(ctx.ends).toStrictEqual([]);
});

test('#wakeVM throws the survivor that the release of a failed jail prepare finds, named for its group', async () => {
  const base = createTestVmOperations();
  const queued: string[] = [];

  // the wake's operation row holds the group ID that impd gave this wake
  const operations: TestVmOperations = {
    ...base,
    createRunner: (definitions) => {
      const runner = base.createRunner(definitions);

      return {
        ...runner,
        start: async (definition, input) => {
          const outcome = await runner.start(definition, input);

          if (outcome.kind === 'queued') {
            queued.push(outcome.operationId);
          }

          return outcome;
        },
      };
    },
  };

  const ctx = setupTest({ operations });

  ctx.createImpDir('vm');

  await base.seedSleepingImp('vm');

  const stub = buildStubJails();

  stub.refusePrepare(new Error('mount --rbind: no space'));
  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  const [operationId] = queued;

  invariant(operationId !== undefined);

  const wake = await base.readOperation(operationId);

  const params = WakeParamsSchema.parse(wake?.params);

  // impd records a survivor by its class, so a plain error with the same fields would not do
  invariant(error instanceof VmSurvivedError);

  expect(error).toMatchObject({ pid: 777, vmId: params.vmId });
});

test('#wakeVM starts a jailed VM through the merge wrapper, which runs the jailer outside the chroot', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const wrapper = createStubKsmExec(ctx.directoryPath);

  const command = buildJailerCommand({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase: join(ctx.directoryPath, 'jail'),
    impId: 'vm',
    user: { uid: 900_000, gid: 900_000 },
    apiSocket: paths.apiSocket,
  });

  await expect(
    ctx
      .createRuntime(buildStubJails({ argv: command }).jails, {
        readFile: readFileSync,
        mergeWrapper: wrapper.path,
      })
      .wakeVM(ctx.buildWake()),
  ).rejects.toThrow('did not open its API socket');

  expect(wrapper.readArgv()).toStrictEqual([...command]);
});

test('#wakeVM loads the snapshot with dirty page tracking, so the next sleep takes a diff', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = ctx.createRuntime(buildStubJails({ argv }).jails, {}).wakeVM(ctx.buildWake());

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /',
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"File","backend_path":"${paths.memFile}"},"resume_vm":false,"track_dirty_pages":true,"vsock_override":{"uds_path":"${paths.vsockSocket}"}}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);
});

test('#wakeVM waits 15 s for the agent of a resumed guest before it fails the wake', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });
  const clock = createFakeClock();

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      clock: buildAdvancingClock(clock),
    })
    .wakeVM(ctx.buildWake());

  await expect(waking).rejects.toThrow(
    /^wake failed: agent did not answer within 15000 ms \(last error: /u,
  );
});

test('#wakeVM removes the userfaultfd node of the jail after the load and before the seal', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['PATCH /vm'],
    }),
    onNote: (note) => {
      appendFileSync(ctx.logPath, `${note}\n`);
    },
  });

  const waking = ctx
    .createRuntime(stub.jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n').slice(1)).toStrictEqual([
    'GET /',
    'PUT /snapshot/load',
    'remove uffd device vm',
    'seal',
    'PATCH /vm',
    'release vm',
  ]);
});

test('#wakeVM loads a 2M snapshot through its page handler on 2 MiB pages, with no dirty page tracking', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, 'guest pages');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /',
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"Uffd","backend_path":"${paths.uffdSocket}"},"resume_vm":false,"huge_pages":"2M","vsock_override":{"uds_path":"${paths.vsockSocket}"}}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);

  expect(handler.readStarts()).toStrictEqual([
    {
      options: { socket: paths.uffdSocket, uid: '900000', gid: '900000' },
      served: 'guest pages',
    },
  ]);
});

test('#wakeVM stops the page handler of a 2M wake that fails', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  await waitFor(() => {
    expect(readHandlerState(paths).state).toBe('gone');
  });
});

test('#wakeVM names its group in the error when the jail cleanup of a failed wake finds a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(error).toMatchObject({ pid: 777, vmId: readGroupRecord(paths)?.vmId });
  expect(readGroupRecord(paths)?.vmId).toStartWith('v_');
});

test('#wakeVM names its group in the error when Firecracker exits early and the jail cleanup finds a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails({ argv: ['/bin/false'] });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(error).toMatchObject({ pid: 777, vmId: readGroupRecord(paths)?.vmId });
  expect(readGroupRecord(paths)?.vmId).toStartWith('v_');
});

test('#wakeVM returns the counts the page handler of a 2M wake made by the time the guest answers', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, 'guest pages');

  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await waitFor(() => {
    expect(existsSync(paths.uffdPidFile)).toBeTrue();
  });

  const handlerPid = Number(readFileSync(paths.uffdPidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  // a Ping answers the resumed request too: both messages hold ok as field 1
  await startStubAgent(paths.vsockSocket, (socket) => {
    writeStubUffdStats(paths.uffdStatsFile, { faults: 57, blocks: 40, serveNs: 96_200_000 });

    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, version: '0.1.0' }),
    );
  });

  const woke = await waking;

  const vmPid = readGroupRecord(paths)?.vmm?.pid;

  invariant(vmPid !== undefined);

  onTestFinished(() => {
    stopPid(vmPid);
  });

  expect(woke.vm.pageHandler).toStrictEqual({ faults: 57, blocks: 40, serveMs: 96 });
});

test('#wakeVM refuses a 2M snapshot with no page handler before it loads', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {})
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('IMP_HUGE_PAGES is off');

  expect(existsSync(ctx.logPath)).toBeFalse();
});

test('#wakeVM loads a 2M snapshot on host pages with dirty page tracking when it is asked for none', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {})
    .wakeVM(ctx.buildWake({ hugePages: 'None' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /',
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"File","backend_path":"${paths.memFile}"},"resume_vm":false,"track_dirty_pages":true,"huge_pages":"None","vsock_override":{"uds_path":"${paths.vsockSocket}"}}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);
});

test('#sleepVM writes the blocks a woken 2M VM holds over a copy of the file its page handler serves', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}${'c'.repeat(4096)}`);

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: baseMem,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: {
      pages: 'ABC',
      dirtyPages: [],
      isTrackingDirtyPages: false,
      hugePages: '2M',
      presentPages: [1],
    },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(
    `${'a'.repeat(4096)}${'B'.repeat(4096)}${'c'.repeat(4096)}`,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);

  expect(timings).toContainKey('copyBase');
});

test('#sleepVM writes the blocks a cold-booted 2M VM holds over an empty memory file', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: {
      pages: 'AB',
      dirtyPages: [],
      isTrackingDirtyPages: false,
      hugePages: '2M',
      presentPages: [0],
    },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'A'.repeat(4096)}${'\0'.repeat(4096)}`);
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Diff"');
  expect(timings).not.toContainKey('copyBase');
});

test('#sleepVM refuses a 2M VM whose page handler is gone and leaves it running', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    memory: { pages: 'AB', dirtyPages: [], isTrackingDirtyPages: false, hugePages: '2M' },
  });

  writeFileSync(paths.uffdPidFile, '999999999\n');

  await expect(
    ctx
      .createRuntime(buildStubJails().jails, {})
      .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths }),
  ).rejects.toThrowWithMessage(Error, 'its page handler is gone, so its memory cannot be read');

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
  expect(existsSync(paths.memFile)).toBeFalse();
  expect(ctx.limits).toStrictEqual([]);
  expect(existsSync(ctx.logPath)).toBeFalse();
});

test('it runs boot, wake and sleep as steps in a fixed order', async () => {
  const calls: string[] = [];
  const fake = buildStubVmm();
  const stubRunner = fake.startGeneration();

  const record =
    <Args extends unknown[], Result>(name: string, call: (...args: Args) => Promise<Result>) =>
    (...args: Args): Promise<Result> => {
      calls.push(name);

      return call(...args);
    };

  const ctx = setupTest({
    runner: () => ({
      ...stubRunner,
      launch: record('launch', stubRunner.launch),
      configureBoot: record('configureBoot', stubRunner.configureBoot),
      loadMemory: record('loadMemory', stubRunner.loadMemory),
      resume: record('resume', stubRunner.resume),
      waitForGuest: record('waitForGuest', stubRunner.waitForGuest),
      checkMemory: (paths) => {
        calls.push('checkMemory');
        stubRunner.checkMemory(paths);
      },
      copyMemoryBase: record('copyMemoryBase', stubRunner.copyMemoryBase),
      pause: record('pause', stubRunner.pause),
      writeMemory: record('writeMemory', stubRunner.writeMemory),
      commitMemory: record('commitMemory', stubRunner.commitMemory),
      stopVm: record('stop', stubRunner.stopVm),
      releaseVm: record('release', stubRunner.releaseVm),
    }),
  });

  const paths = ctx.createImpDir('vm');

  const booted = await ctx.runtime.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await ctx.runtime.sleepVM(booted.handle, { ...ctx.placement, target: paths });
  await ctx.runtime.wakeVM(ctx.buildWake());

  expect(calls).toStrictEqual([
    'launch',
    'configureBoot',
    'resume',
    'waitForGuest',
    'checkMemory',
    'copyMemoryBase',
    'pause',
    'writeMemory',
    'stop',
    'commitMemory',
    'launch',
    'loadMemory',
    'resume',
    'waitForGuest',
  ]);
});

test('#sleepVM times the pause from the end of a base preparation that reports no marks', async () => {
  const stubRunner = buildStubVmm().startGeneration();

  const ctx = setupTest({
    runner: () => ({
      ...stubRunner,
      copyMemoryBase: async (paths, target, cloneBase) => {
        const base = await stubRunner.copyMemoryBase(paths, target, cloneBase);

        const endsAtMs = performance.now() + 60;

        while (performance.now() < endsAtMs) {
          // the work of a base preparation that marks nothing
        }

        return { ...base, timings: {} };
      },
    }),
  });

  const paths = ctx.createImpDir('vm');

  const booted = await ctx.runtime.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  const timings = await ctx.runtime.sleepVM(booted.handle, { ...ctx.placement, target: paths });

  expect(timings['pause']).toBeGreaterThanOrEqual(50);
});

test('#sleepVM reports the marks of its work in the order it ran', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  const marks = Object.keys(timings);

  expect({ first: marks.slice(0, 4), last: marks.at(-1) }).toStrictEqual({
    first: ['copyBase', 'pause', 'snapshot', 'kill'],
    last: 'flush',
  });
});

test('#sleepVM keeps the sockets of a VM that survives its stop, and resumes nothing', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const slot = buildSnapshotPaths(join(paths.directory, 'watchdog'));
  const stub = buildStubJails();

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const sleeping = ctx.createRuntime(stub.jails, {}).sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
    ...ctx.placement,
    target: slot,
  });

  const failure = await sleeping.catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(VmSurvivedError);
  expect(failure).toMatchObject({ vmId: `v_${String(vm.pid)}` });

  expect({
    isApiSocketKept: existsSync(paths.apiSocket),
    vmId: readGroupRecord(paths)?.vmId,
    resumes: readFileSync(ctx.logPath, 'utf8')
      .split('\n')
      .filter((line) => line.includes('Resumed')),
  }).toStrictEqual({
    isApiSocketKept: true,
    vmId: `v_${String(vm.pid)}`,
    resumes: [],
  });
});

test('#bootVM fails a boot whose version read fails before it starts the guest', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['GET /version'],
  });

  const starting = ctx.createRuntime(buildStubJails({ argv }).jails, {}).bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await expect(starting).rejects.toThrow('boot failed');

  expect(readFileSync(ctx.logPath, 'utf8')).not.toInclude('PUT /actions');
});

test('#bootVM throws the VmSurvivedError that the cleanup of a failed boot finds', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['GET /version'],
    }),
  });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const starting = ctx.createRuntime(stub.jails, {}).bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await expect(starting).rejects.toBeInstanceOf(VmSurvivedError);
  await expect(starting).rejects.toMatchObject({ vmId: expect.stringMatching(/^v_/u) });
});

test('#stopVm throws the survivor of the record when a stray fails to stop in another way', async () => {
  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid) => {
        const failure = pid === 20 ? new Error('stray stop failed') : new VmSurvivedError(pid);

        return Promise.reject(failure);
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await expect(ctx.runtime.stopVm(handle, { isGraceful: false })).rejects.toThrowWithMessage(
    VmSurvivedError,
    'firecracker 10 survived SIGKILL',
  );
});

test.each([
  { prepare: 'stop', cut: 'launch' },
  { prepare: 'sleep', cut: 'launch' },
  { prepare: 'sleep', cut: 'loadMemory' },
  { prepare: 'sleep', cut: 'resume' },
] as const)('it holds a VM lost after $cut when restarting from $prepare', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest().startGuest(stack);

  await ctx.client.imps[row.prepare]({ name: 'dev' });

  const held = ctx.fake.holdCall(row.cut, 'after');

  ignoreRejection(ctx.client.imps.start({ name: 'dev' }), 'impd restarts during launch');

  await held.reached;

  writeFileSync(ctx.taintPath, '128');

  ctx.fake.alive.clear();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect([imp?.hasOopsHold, imp?.vmId, ctx.fake.alive.size]).toStrictEqual([true, null, 0]);
});

test.each([
  { prepare: 'sleep', cut: 'loadMemory', failure: 'load' },
  { prepare: 'sleep', cut: 'resume', failure: 'guestResume' },
  { prepare: 'stop', cut: 'resume', failure: 'guestResume' },
] as const)('it holds a lost VM before retrying $cut after $prepare', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest().startGuest(stack);

  await ctx.client.imps[row.prepare]({ name: 'dev' });

  const held = ctx.fake.holdCall(row.cut, 'before');
  const starting = ctx.client.imps.start({ name: 'dev' });

  await held.reached;

  writeFileSync(ctx.taintPath, '128');

  ctx.fake.alive.clear();
  ctx.fake.queue(row.failure, 'fail');
  held.release();

  await expect(starting).rejects.toThrow();

  const imp = await readImpByName(ctx.db, 'dev');

  expect([imp?.hasOopsHold, imp?.vmId, ctx.fake.alive.size]).toStrictEqual([true, null, 0]);
});

test.each(['stop', 'sleep'] as const)(
  'it holds an interrupted launch from %s when the group is already gone',
  async (prepare) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest().startGuest(stack);

    await ctx.client.imps[prepare]({ name: 'dev' });

    const before = await readImpByName(ctx.db, 'dev');

    invariant(before);

    const paths = buildTestVmPaths(ctx.dataDir, before.id);
    const held = ctx.fake.holdCall('launch', 'after');

    ignoreRejection(ctx.client.imps.start({ name: 'dev' }), 'impd restarts during launch');

    await held.reached;

    invariant(readGroupRecord(paths));
    writeFileSync(ctx.taintPath, '128');

    ctx.fake.alive.clear();

    removeGroupRecord(paths);

    await ctx.restartImpd();

    const after = await readImpByName(ctx.db, 'dev');

    expect([after?.hasOopsHold, after?.vmId, ctx.fake.alive.size]).toStrictEqual([true, null, 0]);
  },
);

test('it reports the VM that exited before the wake socket opened', async () => {
  const ctx = setupTest();
  const stub = buildStubJails({ argv: ['/bin/false'] });

  ctx.createImpDir('vm');

  await expect(ctx.createRuntime(stub.jails, {}).wakeVM(ctx.buildWake())).rejects.toThrow(
    'did not open its API socket',
  );

  expect(ctx.ends).toStrictEqual([
    {
      impID: 'vm',
      vmID: expect.stringMatching(/^v_/u),
      kind: 'wake',
      how: 'lost',
      recovered: false,
      startedAtMs: expect.any(Number),
    },
  ]);
});

test('it reports the VM that exited before the boot socket opened', async () => {
  const ctx = setupTest();
  const stub = buildStubJails({ argv: ['/bin/false'] });

  ctx.createImpDir('vm');

  await expect(
    ctx.createRuntime(stub.jails, {}).bootVM(
      {
        vmId: buildVmId(),
        ...ctx.placement,
        arch: 'x86_64',
        kernelPath: '/kernel',
        systemDrivePath: '/drive',
        hostname: 'guest',
        vcpus: 1,
        maxMemoryMib: 512,
        dns: [],
        isIdentityReset: false,
      },
      ctx.lease,
    ),
  ).rejects.toThrow('did not open its API socket');

  expect(ctx.ends).toStrictEqual([
    {
      impID: 'vm',
      vmID: expect.stringMatching(/^v_/u),
      kind: 'boot',
      how: 'lost',
      recovered: false,
      startedAtMs: expect.any(Number),
    },
  ]);
});

test('#wakeVM releases the processes of a launch that fails after its Firecracker exited', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths) => ({
      launch: (plan) => {
        const paths = findPaths('vm');

        writeGroupRecord(paths, {
          impId: 'vm',
          vmId: plan.vmId,
          jailUid: null,
          vmm: { pid: 999_999, startTicks: 0 },
          jailer: null,
          pageHandler: null,
          apiSocket: paths.apiSocket,
        });

        return Promise.reject(new Error('the page handler never answered'));
      },
      probeVmAlive: () => false,
      readVmStartTicks: () => null,
      releaseVm: () => {
        calls.push('release');

        return Promise.resolve();
      },
    }),
  });

  const waking = ctx.runtime.wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('wake failed: stubbed');

  expect(calls).toStrictEqual(['release']);
});

test('#wakeVM leaves no process and no group when its snapshot load fails', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PUT /snapshot/load'],
  });

  const error = await ctx
    .createRuntime(buildStubJails({ argv }).jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  expect(error).toMatchObject({ message: expect.stringMatching(/^wake failed: .*refused PUT/v) });
  expect(error).not.toBeInstanceOf(VmSurvivedError);
  expect(probeProcessAlive(pid, paths.apiSocket)).toBeFalse();
  expect(readGroupRecord(paths)).toBeNull();
  expect(ctx.limits).toStrictEqual(['lifted', 'applied']);
});

test.each([
  {
    code: 'none',
    memory: 'none',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'none' },
    isMemoryKept: false,
    wakes: 0,
    launches: 0,
    limits: ['lifted', 'memory lifted'],
  },
  {
    code: 'incompatible',
    memory: 'incompatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'incompatible', part: 'vmmVersion', was: 'v0.0.1', now: 'v1.20.0' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
    limits: ['lifted', 'memory lifted'],
  },
  {
    code: 'no-room',
    memory: 'compatible',
    admission: { kind: 'no-room', detail: 'no room' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'no-room', detail: 'no room' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
    limits: ['lifted', 'memory lifted'],
  },
  {
    code: 'load-failed',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'fail',
    agentVersion: undefined,
    reason: { code: 'load-failed', detail: 'wake failed: no agent', isOomKill: false },
    isMemoryKept: true,
    wakes: 0,
    launches: 1,
    limits: ['lifted', 'memory lifted', 'lifted', 'applied'],
  },
  {
    code: 'wrong-guest',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: '0.0.0',
    reason: {
      code: 'wrong-guest',
      detail: `the agent answered as ${STUB_AGENT_VERSION}, not 0.0.0`,
    },
    isMemoryKept: false,
    wakes: 1,
    launches: 1,
    limits: ['lifted', 'memory lifted', 'lifted', 'applied', 'applied'],
  },
] as const)(
  '#wakeVM boots fresh under boot with a $code fallback, and launches a restore only when it must',
  async (row) => {
    const fake = buildStubVmm();

    const ctx = setupTest({
      runner: () => fake.startGeneration(),
      wake: { hasGrant: () => true, probeMemoryKept: () => Promise.resolve(row.isMemoryKept) },
    });

    await ctx.sleepVM();

    fake.queue('wake', row.wake);

    const outcome = await ctx.runtime.wakeVM(
      ctx.buildWake({
        onUnusableMemory: 'boot',
        memory: ctx.memories[row.memory],
        admission: row.admission,
        expectedAgentVersion: row.agentVersion,
      }),
    );

    expect(outcome).toStrictEqual({
      kind: 'booted',
      vm: ctx.freshVm,
      fallback: { reason: row.reason, atMs: expect.any(Number), isMemoryKept: row.isMemoryKept },
    });

    expect(ctx.freshBoots).toStrictEqual([
      { reason: row.reason, atMs: expect.any(Number), isMemoryKept: row.isMemoryKept },
    ]);

    expect({
      launches: fake.wakePlans.length,
      wakes: fake.wakes.length,
      limits: ctx.limits,
    }).toStrictEqual({
      launches: row.launches,
      wakes: row.wakes,
      limits: [...row.limits],
    });
  },
);

test.each([
  {
    code: 'none',
    memory: 'none',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'none' },
    isMemoryKept: false,
    wakes: 0,
    launches: 0,
  },
  {
    code: 'incompatible',
    memory: 'incompatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'incompatible', part: 'vmmVersion', was: 'v0.0.1', now: 'v1.20.0' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
  },
  {
    code: 'no-room',
    memory: 'compatible',
    admission: { kind: 'no-room', detail: 'no room' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'no-room', detail: 'no room' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
  },
  {
    code: 'load-failed',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'fail',
    agentVersion: undefined,
    reason: { code: 'load-failed', detail: 'wake failed: no agent', isOomKill: false },
    isMemoryKept: true,
    wakes: 0,
    launches: 1,
  },
  {
    code: 'wrong-guest',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: '0.0.0',
    reason: {
      code: 'wrong-guest',
      detail: `the agent answered as ${STUB_AGENT_VERSION}, not 0.0.0`,
    },
    isMemoryKept: false,
    wakes: 1,
    launches: 1,
  },
] as const)(
  '#wakeVM throws UnusableMemoryError with a $code reason under fail, and boots nothing',
  async (row) => {
    const fake = buildStubVmm();

    const ctx = setupTest({
      runner: () => fake.startGeneration(),
      wake: { probeMemoryKept: () => Promise.resolve(row.isMemoryKept) },
    });

    await ctx.sleepVM();

    fake.queue('wake', row.wake);

    const error = await ctx.runtime
      .wakeVM(
        ctx.buildWake({
          onUnusableMemory: 'fail',
          memory: ctx.memories[row.memory],
          admission: row.admission,
          expectedAgentVersion: row.agentVersion,
        }),
      )
      .catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(UnusableMemoryError);

    expect(error).toMatchObject({
      fallback: { reason: row.reason, isMemoryKept: row.isMemoryKept },
    });

    expect({
      boots: ctx.freshBoots,
      launches: fake.wakePlans.length,
      wakes: fake.wakes.length,
    }).toStrictEqual({
      boots: [],
      launches: row.launches,
      wakes: row.wakes,
    });
  },
);

test.each([
  {
    failure: 'PUT /snapshot/load',
    detail:
      'wake failed: firecracker PUT /snapshot/load: 400 {"fault_message":"refused PUT /snapshot/load"}',
    isMemoryKept: true,
  },
  {
    failure: 'PATCH /vm',
    detail: 'wake failed: firecracker PATCH /vm: 400 {"fault_message":"refused PATCH /vm"}',
    isMemoryKept: false,
  },
] as const)(
  '#wakeVM reports the memory kept $isMemoryKept when the load fails at $failure',
  async (row) => {
    const ctx = setupTest({ wake: { probeMemoryKept: () => Promise.resolve(row.isMemoryKept) } });
    const paths = ctx.createImpDir('vm');

    mkdirSync(paths.snapshotDir, { recursive: true });
    writeFileSync(paths.memFile, '');

    const argv = buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: [row.failure],
    });

    const outcome = await ctx
      .createRuntime(buildStubJails({ argv }).jails, {})
      .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }));

    expect(outcome).toStrictEqual({
      kind: 'booted',
      vm: ctx.freshVm,
      fallback: {
        reason: { code: 'load-failed', detail: row.detail, isOomKill: false },
        atMs: expect.any(Number),
        isMemoryKept: row.isMemoryKept,
      },
    });
  },
);

test('#wakeVM reports the memory gone when the fresh boot takes it', async () => {
  const ctx = setupTest({
    onFreshBoot: (findPaths) => {
      rmSync(findPaths('vm').memFile);
    },
  });

  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const outcome = await ctx.runtime.wakeVM(
    ctx.buildWake({ onUnusableMemory: 'boot', memory: ctx.memories.incompatible }),
  );

  expect(outcome).toStrictEqual({
    kind: 'booted',
    vm: ctx.freshVm,
    fallback: {
      reason: { code: 'incompatible', part: 'vmmVersion', was: 'v0.0.1', now: 'v1.20.0' },
      atMs: expect.any(Number),
      isMemoryKept: false,
    },
  });
});

test('#wakeVM never boots fresh when a process of the failed wake survives', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM never boots fresh when the cleanup error of the failed wake wraps a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(
    new Error('release failed', {
      cause: new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes', 'v_survivor'),
    }),
  );

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toMatchObject({ name: 'VmSurvivedError', pid: 777 });
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM never boots fresh when a survivor sits nine causes deep in the cleanup error', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  const wrapped = Array.from({ length: 9 }).reduce<Error>(
    (cause) => new Error('release failed', { cause }),
    new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes', 'v_survivor'),
  );

  stub.refuseRelease(wrapped);

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toMatchObject({ name: 'VmSurvivedError', pid: 777 });
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM fails as a survivor, and boots nothing fresh, when the stop of the failed wake fails', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(new Error('release failed'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM boots fresh when the log of a failed wake cannot be read, since its undo stopped the VM', async () => {
  const stubRunner = buildStubVmm().startGeneration();

  const ctx = setupTest({
    runner: () => ({
      ...stubRunner,
      loadMemory: () => Promise.reject(new Error('the snapshot load was refused')),
      describeFailure: () => {
        throw new Error('the failure log cannot be read');
      },
    }),
  });

  ctx.createImpDir('vm');

  const outcome = await ctx.runtime.wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }));

  expect(outcome).toMatchObject({
    kind: 'booted',
    fallback: { reason: { code: 'load-failed', detail: 'the failure log cannot be read' } },
  });
});

test('#wakes finds no VM behind a record that outlived the stop of its VM', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.runDir, { recursive: true });

  writeGroupRecord(paths, {
    impId: 'vm',
    vmId: 'v_one',
    jailUid: null,
    vmm: { pid: 10, startTicks: 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
    stopped: true,
  });

  expect(ctx.runtime.wakes.findVM('v_one')).toBeNull();
});

test('#bootVM configures the VM only after the disk that its caller is still making exists', async () => {
  const calls: string[] = [];
  const disk = { isReady: false, ready: Promise.withResolvers<void>() };
  const base = createTestVmOperations();
  const queued: string[] = [];

  // the test reads the boot operation to see which step it is on
  const operations: TestVmOperations = {
    ...base,
    createRunner: (definitions) => {
      const runner = base.createRunner(definitions);

      return {
        ...runner,
        start: async (definition, input) => {
          const outcome = await runner.start(definition, input);

          if (outcome.kind === 'queued') {
            queued.push(outcome.operationId);
          }

          return outcome;
        },
      };
    },
  };

  const ctx = setupTest({
    operations,
    runner: () => ({
      launch: (plan) => {
        const record = {
          impId: plan.paths.impId,
          vmId: plan.vmId,
          jailUid: null,
          vmm: { pid: 4242, startTicks: 0 },
          jailer: null,
          pageHandler: null,
          apiSocket: plan.paths.apiSocket,
        };

        mkdirSync(plan.paths.runDir, { recursive: true });
        writeGroupRecord(plan.paths, record);

        calls.push('launch');

        return Promise.resolve({ group: record, timings: {} });
      },
      configureBoot: () => {
        const call = disk.isReady ? 'configure after disk' : 'configure before disk';

        calls.push(call);

        return Promise.resolve();
      },
      resume: () => Promise.resolve(),
      waitForGuest: () =>
        Promise.resolve({ firecrackerVersion: 'v1', agentVersion: '0.1.0', timings: {} }),
    }),
  });

  const booting = ctx.runtime.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
      diskReady: disk.ready.promise,
    },
    ctx.lease,
  );

  // the boot is on its configure step while the disk is still being made
  await waitFor(async () => {
    const operation = await operations.readOperation(queued[0] ?? '');

    expect(operation?.currentStep).toBe('configureBoot');
  });

  await setImmediatePromise();

  const callsWhileDiskPends = [...calls];

  disk.isReady = true;

  disk.ready.resolve();

  await booting;

  expect({ callsWhileDiskPends, calls }).toStrictEqual({
    callsWhileDiskPends: ['launch'],
    calls: ['launch', 'configure after disk'],
  });
});

test('#bootVM fails a boot whose disk fails with the disk error, and stops the VM', async () => {
  const stopped: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      launch: (plan) => {
        const record = {
          impId: plan.paths.impId,
          vmId: plan.vmId,
          jailUid: null,
          vmm: null,
          jailer: null,
          pageHandler: null,
          apiSocket: plan.paths.apiSocket,
        };

        mkdirSync(plan.paths.runDir, { recursive: true });
        writeGroupRecord(plan.paths, record);

        return Promise.resolve({ group: record, timings: {} });
      },
      releaseVm: (paths) => {
        stopped.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  const booting = ctx.runtime.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
      diskReady: Promise.reject(new Error('the disk is full')),
    },
    ctx.lease,
  );

  await expect(booting).rejects.toThrow('the disk is full');

  expect(stopped).toStrictEqual(['vm']);
  expect(readGroupRecord(ctx.findPaths('vm'))).toBeNull();
});

test('#wakeVM commits the imp as running in the step that sees its guest answer', async () => {
  const fake = buildStubVmm();
  const operations = createTestVmOperations();
  const ctx = setupTest({ runner: () => fake.startGeneration(), operations });

  await ctx.sleepVM();
  await operations.seedSleepingImp('vm');
  await ctx.runtime.wakeVM(ctx.buildWake());

  const imp = await operations.readImp('vm');

  expect(imp?.state).toBe('running');
});

test('#wakeVM fails with a lease error, and boots nothing fresh, when a step cannot read its lease', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  ctx.leaseRead.failure = new Error('database is locked');

  const [woken] = await Promise.allSettled([
    ctx.runtime.wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' })),
  ]);

  expect(woken).toMatchObject({ status: 'rejected', reason: expect.any(LeaseLostError) });
  expect(ctx.freshBoots).toStrictEqual([]);
});

test('#wakeVM boots fresh when its lease setup fails, as it did when the launch set the network up', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const outcome = await ctx.runtime.wakeVM(
    ctx.buildWake({
      onUnusableMemory: 'boot',
      setUpLease: () => Promise.reject(new Error('cannot create tap imp3')),
    }),
  );

  expect(outcome).toStrictEqual({
    kind: 'booted',
    vm: ctx.freshVm,
    fallback: {
      reason: { code: 'load-failed', detail: 'cannot create tap imp3', isOomKill: false },
      atMs: expect.any(Number),
      isMemoryKept: false,
    },
  });
});

test('#wakeVM sets no lease up for a wake with no memory to restore', async () => {
  const calls: string[] = [];
  const ctx = setupTest();

  await ctx.runtime.wakeVM(
    ctx.buildWake({
      onUnusableMemory: 'boot',
      memory: undefined,
      memoryFiles: undefined,
      setUpLease: () => {
        calls.push('set up lease');

        return Promise.resolve(ctx.lease);
      },
    }),
  );

  expect(calls).toStrictEqual([]);
});

test.each(['reused PID', 'two live processes'])(
  'it refuses guest operations when another process can serve the socket (%s)',
  async (situation) => {
    const ctx = setupTest({
      runner: (paths, owner) =>
        situation === 'reused PID'
          ? { readVmStartTicks: () => 777 }
          : {
              listVms: () => [
                { pid: 10, owner, apiSocket: paths('dev').apiSocket },
                { pid: 11, owner, apiSocket: paths('dev').apiSocket },
              ],
            },
    });

    const handle = ctx.writeGroup('dev', 'v_old', 10, null);
    const hotplug = ctx.runtime.hotplug;

    invariant(hotplug);

    const ready = await ctx.runtime.probeAgent(handle);
    const uptime = await ctx.runtime.readGuestUptimeMs(handle);

    const calls = await Promise.allSettled([
      ctx.runtime.dialAgent(handle).connect(1024),
      ctx.runtime.growDisk(handle, 4096),
      hotplug.readGuestMemory(handle),
      hotplug.requestPluggedMib(handle, 64),
    ]);

    expect([
      ready,
      uptime,
      calls.map(
        (result) =>
          result.status === 'rejected' && result.reason instanceof Error && result.reason.message,
      ),
    ]).toStrictEqual([
      false,
      null,
      Array.from({ length: 4 }, () => 'VM v_old is no longer running'),
    ]);
  },
);

test('it stops verified processes without sending a graceful shutdown through a shared socket', async () => {
  const stops: { pid: number; graceful: boolean }[] = [];

  const ctx = setupTest({
    runner: (findPaths, owner) => ({
      listVms: () => [
        { pid: 10, owner, apiSocket: findPaths('dev').apiSocket },
        { pid: 11, owner, apiSocket: findPaths('dev').apiSocket },
        {
          pid: 12,
          owner: { uid: 900_005, cgroup: '/imps/foreign' },
          apiSocket: findPaths('dev').apiSocket,
        },
      ],
      stopVm: (pid, _paths, graceful) => {
        stops.push({ pid, graceful });

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await ctx.runtime.stopVm(handle, { isGraceful: true });

  expect(stops).toStrictEqual([
    { pid: 11, graceful: false },
    { pid: 10, graceful: false },
  ]);
});

test.each(['before adoption', 'after adoption'])(
  'it sends no request over a socket that another jail names %s',
  async (when) => {
    const calls: string[] = [];
    let shared = when === 'before adoption';

    const ctx = setupTest({
      runner: (findPaths, owner) => ({
        listVms: () => [
          { pid: 10, owner, apiSocket: findPaths('dev').apiSocket },
          ...(shared
            ? [
                {
                  pid: 11,
                  owner: { uid: 900_005, cgroup: '/imps/foreign' },
                  apiSocket: findPaths('dev').apiSocket,
                },
              ]
            : []),
        ],
        adoptVm: () => buildFirecrackerHandle('v_one'),
        readVmState: () => {
          calls.push('read');

          return Promise.resolve('Paused');
        },
        resumeVm: () => {
          calls.push('resume');

          return Promise.resolve();
        },
        finishWake: () => {
          calls.push('agent');

          return Promise.resolve({ agentVersion: '1', firecrackerVersion: '1' });
        },
      }),
    });

    ctx.writeGroup('dev', 'v_one', 10, null);

    const [vm] = await ctx.runtime.adoptVms();

    invariant(vm);

    shared = true;

    const result = await vm.resume();

    await expect(vm.wake(() => Promise.resolve())).rejects.toThrow();

    const expected = when === 'before adoption' ? [] : ['read'];

    expect([result, calls]).toStrictEqual(['unresponsive', expected]);
  },
);
