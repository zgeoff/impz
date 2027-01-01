import { onTestFinished } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createMemoryCapture } from '../../core/capture/create-memory-capture';
import type { MemoryCapture } from '../../core/capture/create-memory-capture';
import type { AdoptedVm, KnownImp, RunningVm, VmDriver } from '../../core/drivers/vm/types';
import { buildFirecrackerHandle, buildVmId } from '../../core/drivers/vm/vm-handle';
import type { ReadLease } from '../../core/life/leases/read-step-lease';
import { createMemoryLoads } from '../../core/life/load/create-memory-loads';
import type { Fallback, LoadCalls, MemoryLoads, WakeRequest } from '../../core/life/load/types';
import { createMemorySaves } from '../../core/life/sleep/create-memory-saves';
import type { MemorySaves } from '../../core/life/sleep/types';
import { createBoots } from '../../core/life/start/create-boots';
import type { Boots } from '../../core/life/start/types';
import { createSleepVMs } from '../../core/life/vms/create-sleep-vms';
import type { WakeDependencies } from '../../core/life/vms/types';
import { createVmDriver } from '../../drivers/vm/create-vm-driver';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotLease } from '../../platform/db/slot-lease';
import { IMPD_USER } from '../../platform/process/impd-user';
import { readStartTicks } from '../../platform/process/read-stat-fields';
import type { CpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createFirecrackerBackend } from '../../vm/backends/firecracker/create-firecracker-backend';
import { createGroupIndex } from '../../vm/backends/firecracker/create-group-index';
import type { Jails } from '../../vm/backends/firecracker/create-jails';
import { writeGroupRecord } from '../../vm/backends/firecracker/group-record';
import type { VmOwner } from '../../vm/backends/firecracker/start-firecracker';
import { createVmRunner } from '../../vm/backends/firecracker/vm-runner';
import type { VmRunner, VmRunnerOptions } from '../../vm/backends/firecracker/vm-runner';
import { createVmRuntime } from '../../vm/runtime/create-vm-runtime';
import { buildImpsDir } from '../../vm/storage/build-imp-paths';
import { cloneMemoryFile } from '../../vm/storage/clone-memory-file';
import type { ImpVmPaths } from '../../vm/storage/vm-paths';
import { buildMockSlotLease } from '../host-net/build-mock-slot-lease';
import { buildMockHostIdentity } from './build-mock-host-identity';
import { buildStubCpuCgroups } from './build-stub-cpu-cgroups';
import { buildStubSleepArtifacts } from './build-stub-sleep-artifacts';
import { buildStubWakeDependencies } from './build-stub-wake-dependencies';
import { buildTestVmPaths } from './build-test-vm-paths';
import { createTestVmOperations } from './create-test-vm-operations';
import type { TestVmOperations } from './create-test-vm-operations';

interface SetupOptions {
  readonly runner?: (
    findPaths: (impId: string) => ImpVmPaths,
    ownedByImpd: VmOwner,
  ) => Partial<VmRunner>;

  // what a wake's fresh boot does to the disk before it returns
  readonly onFreshBoot?: (findPaths: (impId: string) => ImpVmPaths) => void;

  // the imps that the adoption is told of, by ID
  readonly imps?: ReadonlyMap<string, KnownImp>;
  readonly cgroups?: CpuCgroups;
  readonly operations?: TestVmOperations;
  readonly wake?: Partial<LoadCalls & WakeDependencies>;

  // what the placement's lease differs in from a host-tap lease of imp vm at slot 3
  readonly lease?: Partial<SlotLease>;
}

interface TestRuntime
  extends
    Omit<VmDriver, 'adoptVms'>,
    Pick<Boots, 'bootVM'>,
    Pick<MemoryCapture, 'runLive'>,
    Pick<MemoryLoads, 'wakeVM'>,
    Pick<MemorySaves, 'sleepVM'> {
  readonly adoptVms: () => Promise<readonly AdoptedVm[]>;

  // runs an operation with no caller that waits for it, as impd does after a restart
  readonly runOperation: (id: string) => Promise<unknown>;
}

export function createTestVmRuntime(options: Readonly<SetupOptions> = {}) {
  const defaultRunner: VmRunner = {
    launch: () => Promise.reject(new Error('the runner call is not stubbed')),
    configureBoot: () => Promise.reject(new Error('the runner call is not stubbed')),
    loadMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    resume: () => Promise.reject(new Error('the runner call is not stubbed')),
    waitForGuest: () => Promise.reject(new Error('the runner call is not stubbed')),
    waitForParkedGuest: () => Promise.reject(new Error('the runner call is not stubbed')),
    checkMemory: () => {},
    createMemoryFiles: () => Promise.reject(new Error('the runner call is not stubbed')),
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
  const cgroupCalls: string[] = [];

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

  const operations = options.operations ?? testOperations;

  // the runtime with the boots, the loads, the saves and the captures that the core runs over it, on
  // one runner
  const createRuntimeFor = (runner: VmRunner): TestRuntime => {
    const built: { vms?: VmDriver; runner?: ReturnType<TestVmOperations['createRunner']> } = {};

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
      findRuntime,
      findRunner,
      findCalls: () => wake,
      findAddress: (slot) =>
        deriveSlotAddress(slot, {
          subnet: { network: 0x0a_42_00_00, prefixLength: 16 },
          portBase: 20_000,
          prefix6: null,
        }),
      readLease,
      readOperation: operations.readOperation,
      admitRecovered: () => Promise.resolve(),
      now: operations.now,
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

    const capture = createMemoryCapture({
      findVMs: createSleepVMs({ findRuntime, findCalls: () => wake }),
      findCalls: () => wake,
      storage,
      now: operations.now,
    });

    built.runner = operations.createRunner([
      ...saves.definitions,
      ...boots.definitions,
      ...loads.definitions,
    ]);

    const vms = createVmRuntime({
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
      stateWaitMs: 300,
      hasMemoryCapture: false,
    });

    built.vms = recordCgroupCalls(vms, cgroupCalls);

    // a wake commits its imp's row, so the imp that it names exists and sleeps
    const wakeVM: MemoryLoads['wakeVM'] = async (request) => {
      if (options.operations === undefined && !seededImps.has(request.impId)) {
        seededImps.add(request.impId);

        await testOperations.seedSleepingImp(request.impId);
      }

      return loads.wakeVM(request);
    };

    const adoptVms = built.vms.adoptVms;

    return {
      ...built.vms,
      adoptVms: () => adoptVms(options.imps ?? new Map()),
      bootVM: boots.bootVM,
      wakeVM,
      sleepVM: saves.sleepVM,
      runLive: capture.runLive,
      runOperation: (id) => findRunner().run(id),
    };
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
    operations,
    cgroupCalls,
    groups,
    directoryPath: dataDir,
    logPath: join(dataDir, 'calls.log'),
    placement,
    ownedByImpd: { uid: IMPD_USER.uid, cgroup: null },
  };
}

function recordCgroupCalls(vms: VmDriver, calls: string[]): VmDriver {
  return {
    ...vms,
    boots: {
      ...vms.boots,
      setupCgroup: (placement) => {
        calls.push(`set up ${placement.impId}`);
        vms.boots.setupCgroup(placement);
      },
      forgetCgroup: (impID) => {
        calls.push(`forget ${impID}`);
        vms.boots.forgetCgroup(impID);
      },
    },
    wakes: {
      ...vms.wakes,
      forgetCgroup: (vmID) => {
        calls.push(`forget ${vmID}`);
        vms.wakes.forgetCgroup(vmID);
      },
    },
    sleeps: {
      ...vms.sleeps,
      setupCgroup: (vm) => {
        calls.push(`set up ${vm.vmId}`);
        vms.sleeps.setupCgroup(vm);
      },
      forgetCgroup: (vmID) => {
        calls.push(`forget ${vmID}`);
        vms.sleeps.forgetCgroup(vmID);
      },
    },
  };
}
