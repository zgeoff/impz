import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AgentError } from '@impz/daemon/host/vm/agent-client/agent-connection';
import {
  buildAgentOutdatedError,
  hasFeature,
} from '@impz/daemon/host/vm/agent-client/build-agent-outdated-error';
import type { JailUser } from '@impz/daemon/host/vm/backends/firecracker/create-jails';
import type { TemplateBuildPlan } from '@impz/daemon/host/vm/backends/firecracker/create-template-vm';
import type {
  InstanceState,
  SnapshotType,
} from '@impz/daemon/host/vm/backends/firecracker/firecracker-client';
import {
  readGroupRecord,
  writeGroupRecord,
} from '@impz/daemon/host/vm/backends/firecracker/group-record';
import type { GroupRecord } from '@impz/daemon/host/vm/backends/firecracker/group-record';
import { isImpVm } from '@impz/daemon/host/vm/backends/firecracker/start-firecracker';
import type { VmOwner } from '@impz/daemon/host/vm/backends/firecracker/start-firecracker';
import type { UffdStats } from '@impz/daemon/host/vm/backends/firecracker/start-uffd-handler';
import type { VmRunner } from '@impz/daemon/host/vm/backends/firecracker/vm-runner';
import { writeSnapshotBase } from '@impz/daemon/host/vm/backends/firecracker/write-snapshot-base';
import type { VmHandle } from '@impz/daemon/host/vm/imps-contract/vm-handle';
import { buildFirecrackerHandle, buildVmId } from '@impz/daemon/host/vm/imps-contract/vm-handle';
import { VmSurvivedError } from '@impz/daemon/host/vm/imps-contract/vm-survived-error';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { startStubAgent } from './start-stub-agent';
import type { StubAgentHandler } from './start-stub-agent';

// The paths of an imp's VM, as the runner is given them: the stub plays the runner, so it takes the
// type from the runner's own signature and names no vm-only type of its own.
type ImpVmPaths = Parameters<VmRunner['readPid']>[0];

type LaunchPlan = Parameters<VmRunner['launch']>[0];

type LoadPlan = Parameters<VmRunner['loadMemory']>[2];

type WakeLaunchPlan = LaunchPlan & { hugePages?: LoadPlan['hugePages'] };

type SnapshotTarget = Parameters<VmRunner['copyMemoryBase']>[1];

// what a boot is given: the plan that launches the VM and the one that configures it
export type StubBootPlan = Parameters<VmRunner['configureBoot']>[2] &
  Pick<LaunchPlan, 'paths' | 'firecrackerBin' | 'cgroup' | 'jail'>;

export type StubWakePlan = Pick<
  LaunchPlan,
  'paths' | 'firecrackerBin' | 'cgroup' | 'jail' | 'readOnlyFiles'
> &
  LoadPlan;

type StubGuestReady = Awaited<ReturnType<VmRunner['waitForGuest']>>;

// a VM that a boot or a wake has run through every step
export type StubStartedVm = StubGuestReady & {
  readonly pid: number;
  readonly handle: VmHandle;
  readonly hugePages: NonNullable<LoadPlan['hugePages']> | 'None';
};

// the runner of a generation, with the three lifecycle calls that run its steps in order
export type StubVmRunner = VmRunner & {
  readonly startVm: (plan: StubBootPlan) => Promise<StubStartedVm>;
  readonly wakeVm: (plan: StubWakePlan) => Promise<StubStartedVm>;
  readonly sleepVm: (
    pid: number,
    paths: ImpVmPaths,
    cgroup: LaunchPlan['cgroup'],
    target: SnapshotTarget,
  ) => Promise<Readonly<Record<string, number>>>;
};

// What a boot template's restore was given, as the stub saw it launch: the files and the drive that
// the jail bound in, who runs it, and what its load and claim named once they ran
export interface StubRestorePlan {
  readonly vmId: string;
  readonly impId: string;
  readonly jail: LaunchPlan['jail'];
  readonly cgroup: LaunchPlan['cgroup'];
  readonly netns: string | null;
  readonly systemDrivePath: string | undefined;
  readonly vmstate: string | undefined;
  readonly memFile: string;
  readonly placeholderPath: string;
  tap?: string | undefined;
  vsockPath?: string | undefined;
  hasDirtyTracking?: boolean | undefined;
}

export const STUB_AGENT_VERSION = '0.1.0';
const IMPD_OWNER: VmOwner = { uid: process.getuid?.() ?? 0, cgroup: null };

export type VmStep =
  | 'boot'
  | 'wake'
  | 'sleep'

  // the snapshot of a sleep taking the place of the old one, after its VM is stopped
  | 'commit'
  | 'stop'

  // the resume of a VM that a sleep paused or a wake loaded
  | 'guestResume'
  | 'agentReady'
  | 'grow'
  | 'vmState'

  // the load of a wake's sleep memory, which fails before the guest resumes
  | 'load'
  | 'resume'
  | 'plug'
  | 'template'
  | 'restore'
  | 'parkedAgent'
  | 'claim'

  // a failed wake whose VM then survives its kill, when it fails
  | 'wakeKill'

  // a failed restore whose VM then survives its kill, when it fails
  | 'restoreKill';

// A call of the VM layer that a sleep or a wake makes, which a test can cut before or after
export type VmCall =
  | 'launch'
  | 'loadMemory'
  | 'resume'
  | 'waitForGuest'
  | 'waitForParkedGuest'
  | 'reidentifyGuest'
  | 'claimParkedGuest'
  | 'copyMemoryBase'
  | 'pause'
  | 'writeMemory'
  | 'finishMemory'
  | 'stopVm'
  | 'commitMemory'
  | 'removeJail';

export type VmCallMoment = 'before' | 'after';

export type VmOutcome = 'ok' | 'fail' | 'die' | 'hang';

interface StubGuestControl {
  readonly endOldBoot: () => void;
  readonly probeFrozen: () => boolean;
}

export interface StubVmStart {
  readonly impId: string;
  readonly vsockSocket: string;
  readonly purpose: LaunchPlan['purpose'];

  // unknown until impd has waited for the guest of a boot
  readonly readBootId: () => string | undefined;
  readonly bindGuestControl: (control: StubGuestControl) => void;
  readonly reidentifyGuest: (
    request: Parameters<VmRunner['reidentifyGuest']>[1],
    endOldBoot: () => void,
  ) => string | undefined;
  readonly growDrive: (diskBytes: number) => void;
  readonly shutdown: () => void;
}

// What a test harness does as VMs come and go: it starts and ends the stand-in guest that listens
// on a VM's vsock socket.
export interface StubVmHooks {
  // a wake can serve its guest only after resume succeeds
  onUp: ((vm: StubVmStart) => Promise<void>) | null;

  // a VM that never ran its guest leaves any sleeping guest alone
  onDown: ((impId: string, isSleeping: boolean) => void) | null;
}

export class StubVmError extends Error {
  constructor(message: string) {
    super(message);

    this.name = 'StubVmError';
  }
}

interface Hold {
  readonly reached: Promise<void>;
  readonly release: () => void;
}

export function buildStubBootId(pid: number): string {
  return `00000000-0000-4000-8000-${String(pid).padStart(12, '0')}`;
}

interface FakeGuestMemory {
  baseMib: number;
  pluggedMib: number;
  requestedMib: number;
  usedMib: number;

  unplugFloorMib: number;
}

// Firecracker processes outlive impd, so every impd a test starts shares one
// set of live VMs.
export function buildStubVmm() {
  const alive = new Set<number>();
  const dieAfterBoot = new Set<number>();

  const agent = { version: STUB_AGENT_VERSION };

  const vms = new Map<
    number,
    {
      impId: string;
      apiSocket: string;
      state: InstanceState;
      owner: VmOwner;
      hasGuest: boolean;
      control?: StubGuestControl;
    }
  >();

  const hooks: StubVmHooks = { onUp: null, onDown: null };

  const pidFiles = new Map<string, number>();
  const vsockPaths = new Map<string, string>();
  const vmIds = new Map<number, string>();
  const survivors = new Set<number>();
  const written = new Set<number>();
  const loadFailures = new Map<string, string>();
  const resets = new Map<string, boolean>();
  const wakePlanByVm = new Map<string, number>();

  const wakes: number[] = [];

  const bootIds = new Map<string, string>();

  // every reidentify request that reached an agent, and the claim IDs whose steps the agent ran: an
  // agent answers a repeat of the last claim ID with its first answer and changes nothing
  const reidentifies: {
    claimId: string;
    hostname: string;
    machineId: string;
    isHostKeyReset: boolean;
  }[] = [];

  const identityRuns: string[] = [];

  const lastClaims = new Map<string, { claimId: string; bootId: string }>();

  const identity = { keepsBootId: false, isRefused: false, nextBootNumber: 0 };
  let stopAttempts = 0;
  const stops: { pid: number; graceful: boolean }[] = [];
  const grows: { disk: string; diskBytes: number }[] = [];
  const boots: { hostname: string; isIdentityReset: boolean }[] = [];
  const templateBuilds: { vcpus: number; memoryMib: number }[] = [];

  const restores: {
    hostname: string;
    isIdentityReset: boolean;
    memFile: string;
  }[] = [];

  const sweeps: string[] = [];

  const orphanJails = new Set<string>();

  const restorePlans: StubRestorePlan[] = [];

  const restoredVms = new Set<string>();
  const restorePlanByVm = new Map<string, StubRestorePlan>();
  const claimCounts = new Map<string, number>();
  const restoreResets = new Map<string, boolean>();

  const bootPlans: StubBootPlan[] = [];

  const launchPlans = new Map<string, LaunchPlan>();

  // what each VM's NIC attached to: the namespace it launched in, and the tap that its boot
  // configured, its load named, or its snapshot holds
  const attachments = new Map<string, { netns: string | null; tap: string | null }>();
  const recordedBoots = new Set<string>();

  // the page type of each VM, and whether a page handler serves it, as every restore on 2 MiB has
  const pagesByVm = new Map<
    string,
    { readonly hugePages: 'None' | '2M'; readonly isServed: boolean }
  >();

  // the host tap that each imp's latest boot configured, which a wake's snapshot names; a test sets
  // the check that says which taps exist, so a load into a tap that is gone fails as a real one does
  const snapshotTaps = new Map<string, string>();

  const tapCheck: { isPresent: ((tap: string) => boolean) | null } = { isPresent: null };

  // the time that a launch writes to its record; a test impd sets its own clock
  const clock: { now: () => number } = { now: () => Date.now() };
  const wakePlans: WakeLaunchPlan[] = [];
  const buildPlans: TemplateBuildPlan[] = [];
  const handlerWatches: { pid: number; impId: string }[] = [];
  const removedJails: string[] = [];
  const wakeJails: { jail: JailUser | null; files: string[] }[] = [];

  const usedSnapshots = new Set<string>();

  // the folder of the memory that each woken VM loaded
  const loadedMemory = new Map<string, string>();

  // the kind of snapshot that each sleep took, in order
  const snapshotTypes: SnapshotType[] = [];

  // the memory folder of every load that landed, so a test sees a memory that loads twice
  const loads: string[] = [];

  // the vsock socket that each load named in place of the snapshot's, by VM
  const vsockOverrides = new Map<string, string>();

  // each resume with the disk its root drive was patched to before the guest ran, in order
  const resumes: { vmId: string; patchedDisk: string | null }[] = [];

  // the pid of each paused VM that an adoption tried to resume, in order
  const adoptedResumes: number[] = [];

  // the disk each snapshot of a VM would name for its root drive, after a patch
  const patchedDisks = new Map<string, string>();

  // the VMs that a wake launched, whose resume lets a guest run from the snapshot
  const wokenVmIds = new Set<string>();

  const counter = { nextPid: 1000, generation: 0 };

  const guest: {
    uptimeMs: number;
    identityReset: 'ok' | 'failed' | undefined;
    hasBootId: boolean;
    bootSteps: Readonly<Record<string, number>>;
    pageHandler: UffdStats | undefined;
  } = {
    uptimeMs: 60_000,
    identityReset: 'ok',
    hasBootId: true,
    bootSteps: {},
    pageHandler: undefined,
  };

  const guestMemory = new Map<string, FakeGuestMemory>();

  const readFakeGuestMemory = (directory: string): FakeGuestMemory => {
    const known = guestMemory.get(directory);

    if (known !== undefined) {
      return known;
    }

    const created = {
      baseMib: 512,
      pluggedMib: 0,
      requestedMib: 0,
      usedMib: 100,
      unplugFloorMib: 0,
    };

    guestMemory.set(directory, created);

    return created;
  };

  const queues = new Map<VmStep, VmOutcome[]>();
  const holds = new Map<VmStep, { gate: PromiseWithResolvers<void>; reached: () => void }>();
  const callHolds = new Map<string, { gate: PromiseWithResolvers<void>; reached: () => void }>();

  const hangs = { gate: Promise.withResolvers<void>() };
  const waiting = { hung: 0, parked: 0 };

  const parkedBuilds = new WeakMap<VmRunner, Promise<void>>();

  const pacer: { pace: (step: VmStep) => Promise<void> } = { pace: () => Promise.resolve() };

  // the promise that a hold of the step gates on, once the step reaches it
  const readHold = (step: VmStep): Promise<void> | undefined => {
    const hold = holds.get(step);

    if (hold === undefined) {
      return undefined;
    }

    hold.reached();

    return hold.gate.promise;
  };

  const readCallHold = async (call: VmCall, moment: VmCallMoment): Promise<void> => {
    const hold = callHolds.get(`${call}:${moment}`);

    if (hold !== undefined) {
      hold.reached();

      await hold.gate.promise;
    }
  };

  const chooseOutcome = async (step: VmStep): Promise<Exclude<VmOutcome, 'hang'>> => {
    const held = readHold(step);

    if (held !== undefined) {
      await held;
    }

    await pacer.pace(step);

    const outcome = queues.get(step)?.shift() ?? 'ok';

    if (outcome !== 'hang') {
      return outcome;
    }

    waiting.hung += 1;

    await hangs.gate.promise;

    waiting.hung -= 1;

    return 'ok';
  };

  const startPid = (): number => {
    counter.nextPid += 1;

    return counter.nextPid;
  };

  const setVm = (
    pid: number,
    paths: Readonly<ImpVmPaths>,
    state: InstanceState,
    owner: VmOwner = IMPD_OWNER,
  ): void => {
    vsockPaths.set(paths.impId, paths.vsockSocket);
    alive.add(pid);
    vms.set(pid, { impId: paths.impId, apiSocket: paths.apiSocket, state, owner, hasGuest: false });
  };

  const endVm = (pid: number, hasSnapshot = false): void => {
    const ended = alive.delete(pid) ? vms.get(pid) : undefined;

    if (ended === undefined || !ended.hasGuest) {
      return;
    }

    delete ended.control;

    const hasAnotherGuest = [...alive].some((other) => {
      const vm = vms.get(other);

      return vm?.impId === ended.impId && vm.hasGuest;
    });

    if (!hasAnotherGuest) {
      hooks.onDown?.(ended.impId, hasSnapshot && ended.state === 'Paused');
    }
  };

  const listServing = (paths: Readonly<ImpVmPaths>) =>
    [...vms].filter(([pid, vm]) => alive.has(pid) && vm.apiSocket === paths.apiSocket);

  const findServing = (paths: Readonly<ImpVmPaths>) => listServing(paths).at(-1)?.[1];
  const findServingPid = (paths: Readonly<ImpVmPaths>) => listServing(paths).at(-1)?.[0];

  const waitForever = <T>(onPark?: () => void): Promise<T> => {
    waiting.parked += 1;
    onPark?.();

    return new Promise<T>(() => {});
  };

  const findMemoryPid = (vmID: string): number | null => {
    for (const [pid, vm] of vms) {
      if (
        alive.has(pid) &&
        (vmIds.get(pid) === vmID || vmID === `process:${vm.impId}:${String(pid)}:${String(pid)}`)
      ) {
        return pid;
      }
    }

    return null;
  };

  // the record has the format that production reads, so a restart finds the ID on the disk
  const writeStubVmId = (
    paths: Readonly<ImpVmPaths>,
    pid: number,
    vmId: string,
    launched?: Pick<GroupRecord, 'stage' | 'jailUid'>,
  ): void => {
    mkdirSync(paths.runDir, { recursive: true });

    writeGroupRecord(paths, {
      impId: paths.impId,
      vmId,
      jailUid: launched?.jailUid ?? null,
      vmm: { pid, startTicks: pid },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
      ...(launched?.stage !== undefined && { stage: launched.stage }),
      ...(launched !== undefined && { launchedAtMs: clock.now() }),
    });

    vmIds.set(pid, vmId);
  };

  // A woken VM waits for its load, then for its resume, while a booted one runs from its launch.
  const startFakeVm = async (
    step: 'boot' | 'wake' | 'restore',
    paths: Readonly<ImpVmPaths>,
    vmId: string = buildVmId(),
    jail: JailUser | null = null,
  ) => {
    const outcome = await chooseOutcome(step);

    if (outcome === 'fail') {
      throw new StubVmError(`${step} failed: no agent\nlog tail`);
    }

    const pid = startPid();

    pidFiles.set(paths.pidFile, pid);

    const launchedStage = step === 'boot' ? undefined : 'launched';
    const launchedState = step === 'boot' ? 'Running' : 'Not started';

    // as production's launch does, the record keeps the jail that the VM runs in
    writeStubVmId(paths, pid, vmId, { stage: launchedStage, jailUid: jail?.uid ?? null });

    if (step === 'boot' && outcome === 'die') {
      dieAfterBoot.add(pid);
    }

    if (outcome === 'ok' || dieAfterBoot.has(pid)) {
      setVm(pid, paths, launchedState);
    }

    return {
      pid,
      handle: buildFirecrackerHandle(vmId),
      firecrackerVersion: 'v1.17.0',
      agentVersion: agent.version,
      timings: {},
    };
  };

  const launchBootVm = async (plan: LaunchPlan) => {
    await startFakeVm('boot', plan.paths, plan.vmId, plan.jail);

    lastClaims.delete(plan.paths.apiSocket);
    bootIds.delete(plan.paths.apiSocket);

    return { group: requireStubGroup(plan.paths), timings: {} };
  };

  const launchWokenVm = async (plan: LaunchPlan) => {
    const paths = plan.paths;
    const files = [paths.disk, paths.vmstate, paths.memFile];

    wakeJails.push({ jail: plan.jail, files: files.filter((file) => existsSync(file)) });
    wakePlans.push(plan);
    wakePlanByVm.set(plan.vmId, wakePlans.length - 1);
    wokenVmIds.add(plan.vmId);

    const started = await startFakeVm('wake', paths, plan.vmId, plan.jail).catch(
      async (error: unknown) => {
        if ((await chooseOutcome('wakeKill')) === 'ok') {
          throw error;
        }

        // the VM that failed to load survives its kill, which the failed wake finds out
        const survivor = startPid();

        pidFiles.set(paths.pidFile, survivor);

        writeStubVmId(paths, survivor, plan.vmId);
        setVm(survivor, paths, 'Running');

        survivors.add(survivor);
        loadFailures.set(plan.vmId, 'no agent');

        return { pid: survivor };
      },
    );

    wakes.push(started.pid);

    return { group: requireStubGroup(paths), timings: {} };
  };

  const launchRestoredVm = async (plan: LaunchPlan) => {
    invariant(plan.template !== undefined, 'a restore launches with its template');

    const record: StubRestorePlan = {
      vmId: plan.vmId,
      impId: plan.paths.impId,
      jail: plan.jail,
      cgroup: plan.cgroup,
      netns: plan.netns ?? null,
      systemDrivePath: plan.readOnlyFiles[0],
      vmstate: plan.readOnlyFiles[1],
      memFile: plan.template.memFile,
      placeholderPath: plan.template.placeholderPath,
    };

    restorePlans.push(record);
    restorePlanByVm.set(plan.vmId, record);
    restoredVms.add(plan.vmId);

    await startFakeVm('restore', plan.paths, plan.vmId, plan.jail);

    lastClaims.delete(plan.paths.apiSocket);
    bootIds.delete(plan.paths.apiSocket);

    return { group: requireStubGroup(plan.paths), timings: {} };
  };

  const reidentifyGuest = (
    apiSocket: string,
    request: Parameters<VmRunner['reidentifyGuest']>[1],
    endOldBoot?: () => void,
  ): string | undefined => {
    if (identity.isRefused || !hasFeature(agent.version, 'reidentify')) {
      return undefined;
    }

    reidentifies.push({
      claimId: request.claimId,
      hostname: request.hostname,
      machineId: request.machineId,
      isHostKeyReset: request.isHostKeyReset,
    });

    const last = lastClaims.get(apiSocket);

    if (last?.claimId === request.claimId) {
      return last.bootId;
    }

    endOldBoot?.();
    identity.nextBootNumber += 1;

    identityRuns.push(request.claimId);

    const bootId = identity.keepsBootId
      ? bootIds.get(apiSocket)
      : `00000000-0000-4000-9000-${String(identity.nextBootNumber).padStart(12, '0')}`;

    invariant(bootId !== undefined, 'the guest has no boot ID to keep');

    bootIds.set(apiSocket, bootId);
    lastClaims.set(apiSocket, { claimId: request.claimId, bootId });

    return bootId;
  };

  const startGuest = async (pid: number): Promise<void> => {
    const vm = vms.get(pid);
    const plan = launchPlans.get(vmIds.get(pid) ?? '');

    if (
      !alive.has(pid) ||
      vm === undefined ||
      vm.hasGuest ||
      plan === undefined ||
      hooks.onUp === null
    ) {
      return;
    }

    vm.hasGuest = true;

    await hooks.onUp({
      impId: plan.paths.impId,
      vsockSocket: plan.paths.vsockSocket,
      purpose: plan.purpose,
      readBootId: () => bootIds.get(plan.paths.apiSocket),
      bindGuestControl: (control) => {
        vm.control = control;
      },
      reidentifyGuest: (request, endOldBoot) =>
        reidentifyGuest(plan.paths.apiSocket, request, endOldBoot),
      growDrive: (diskBytes) => {
        grows.push({ disk: plan.paths.disk, diskBytes });
      },
      shutdown: () => {
        endVm(pid);
      },
    });
  };

  const buildRunner = (generation: number): StubVmRunner => {
    const parkedBuild = Promise.withResolvers<void>();

    const runInGeneration = async <T>(call: () => Promise<T>, onPark?: () => void): Promise<T> => {
      if (generation !== counter.generation) {
        return waitForever(onPark);
      }

      const settled = await toSettledResult(call());

      if (generation !== counter.generation) {
        return waitForever(onPark);
      }

      if (settled.status === 'rejected') {
        throw settled.reason;
      }

      return settled.value;
    };

    // a call that a test can hold before it starts and after it has done its work, as a restart
    // that cuts the step at either edge would
    const runCall = <T>(call: VmCall, work: () => Promise<T>): Promise<T> =>
      runInGeneration(async () => {
        await readCallHold(call, 'before');

        const value = await work();

        await readCallHold(call, 'after');

        return value;
      });

    const withGeneration = <T>(read: () => T): T => {
      if (generation !== counter.generation) {
        throw new Error('this impd was replaced');
      }

      return read();
    };

    const runner: VmRunner = {
      launch: (plan) =>
        runCall('launch', () => {
          launchPlans.set(plan.vmId, plan);
          attachments.set(plan.vmId, { netns: plan.netns ?? null, tap: null });

          const launched = match(plan.purpose)
            .with('boot', () => launchBootVm(plan))
            .with('wake', () => launchWokenVm(plan))
            .with('restore', () => launchRestoredVm(plan))
            .exhaustive();

          // with no hook, the launch resolves in the same turns as its steps
          if (hooks.onUp === null || plan.purpose === 'wake') {
            return launched;
          }

          return runBeforeUp(launched, startGuest);
        }),
      configureBoot: (group, _paths, config) =>
        runInGeneration(() => {
          const launch = launchPlans.get(group.vmId);

          invariant(launch !== undefined, `VM ${group.vmId} was never launched`);

          if (!recordedBoots.has(group.vmId)) {
            boots.push({ hostname: config.hostname, isIdentityReset: config.isIdentityReset });

            bootPlans.push({
              ...config,
              paths: launch.paths,
              firecrackerBin: launch.firecrackerBin,
              cgroup: launch.cgroup,
              jail: launch.jail,
            });
          }

          pagesByVm.set(group.vmId, {
            hugePages: config.hugePages === '2M' ? '2M' : 'None',
            isServed: false,
          });

          resets.set(group.vmId, config.isIdentityReset);
          attachments.set(group.vmId, { netns: launch.netns ?? null, tap: config.tap ?? null });

          if (config.tap !== undefined) {
            snapshotTaps.set(config.impId, config.tap);
          }

          return Promise.resolve();
        }),
      loadMemory: (group, paths, plan) =>
        runCall('loadMemory', async () => {
          pagesByVm.set(group.vmId, {
            hugePages: plan.hugePages === '2M' ? '2M' : 'None',
            isServed: plan.hugePages === '2M',
          });

          const restore = restorePlanByVm.get(group.vmId);

          // a boot template's load fails with its launch, in the `restore` step
          if (restore !== undefined) {
            restore.tap = plan.tap;
            restore.vsockPath = plan.vsockPath;
            restore.hasDirtyTracking = plan.hasDirtyTracking;

            attachments.set(group.vmId, { netns: restore.netns, tap: plan.tap ?? null });

            if (plan.vsockPath !== undefined) {
              vsockOverrides.set(group.vmId, plan.vsockPath);
            }

            const restored = findServing(paths);

            if (restored !== undefined) {
              restored.state = 'Paused';
            }

            setStubStage(paths, 'loaded');

            return;
          }

          const wakePlan = wakePlans[wakePlanByVm.get(group.vmId) ?? -1];
          const launched = attachments.get(group.vmId);
          const snapshotTap = plan.tap === undefined ? snapshotTaps.get(paths.impId) : undefined;

          // a load that names no tap attaches to the tap its snapshot holds
          if (launched !== undefined) {
            attachments.set(group.vmId, {
              netns: launched.netns,
              tap: plan.tap ?? snapshotTap ?? null,
            });
          }

          if (snapshotTap !== undefined && tapCheck.isPresent?.(snapshotTap) === false) {
            throw new StubVmError(`load failed: tap ${snapshotTap} does not exist`);
          }

          if (wakePlan !== undefined && plan.hugePages !== undefined) {
            wakePlan.hugePages = plan.hugePages;
          }

          const failure = loadFailures.get(group.vmId);

          if (failure !== undefined) {
            throw new StubVmError(failure);
          }

          if ((await chooseOutcome('load')) !== 'ok') {
            throw new StubVmError('load failed');
          }

          const vm = findServing(paths);

          if (vm !== undefined) {
            vm.state = 'Paused';
          }

          if (plan.vsockPath !== undefined) {
            vsockOverrides.set(group.vmId, plan.vsockPath);
          }

          loadedMemory.set(group.vmId, dirname(plan.memFile));
          loads.push(dirname(plan.memFile));

          setStubStage(paths, 'loaded');
        }),
      resume: (group, paths, options) =>
        runCall('resume', async () => {
          // a boot template's guest runs from its load, as a parked agent that answers only a ping
          if (restoredVms.has(group.vmId)) {
            const restored = findServing(paths);

            if (restored !== undefined) {
              restored.state = 'Running';
            }

            setStubStage(paths, 'started');

            return;
          }

          if ((await chooseOutcome('guestResume')) !== 'ok') {
            throw new StubVmError('resume failed');
          }

          if (options?.diskPath !== undefined) {
            patchedDisks.set(group.vmId, options.diskPath);
          }

          resumes.push({ vmId: group.vmId, patchedDisk: options?.diskPath ?? null });

          const vm = findServing(paths);

          if (wokenVmIds.has(group.vmId)) {
            // a guest cannot run from a memory that no load put in the VM
            if (vm?.state === 'Not started') {
              throw new StubVmError('resume failed: no memory was loaded');
            }

            usedSnapshots.add(loadedMemory.get(group.vmId) ?? paths.snapshotDir);
          }

          if (vm !== undefined) {
            vm.state = 'Running';
          }

          if (wokenVmIds.has(group.vmId)) {
            setStubStage(paths, 'started');

            if (hooks.onUp !== null) {
              await startGuest(readGroupPid(group));
            }
          }
        }),
      waitForGuest: (group, paths, expect) =>
        runCall<StubGuestReady>('waitForGuest', () =>
          match(expect)
            .with({ kind: 'claimed' }, () =>
              Promise.resolve({
                firecrackerVersion: 'v1.17.0',
                agentVersion: agent.version,
                timings: {},
                guestSteps: guest.bootSteps,
                ...(restoreResets.get(group.vmId) === true && {
                  identityReset: guest.identityReset,
                }),
              }),
            )
            .with({ kind: 'wake' }, (wake) =>
              Promise.resolve({
                firecrackerVersion: 'v1.17.0',
                agentVersion: agent.version,
                timings: {},
                bootId: bootIds.get(paths.apiSocket),
                ...(wake.hasPageHandler && { pageHandler: guest.pageHandler }),
              }),
            )
            .with({ kind: 'boot' }, () => {
              const pid = readGroupPid(group);

              if (dieAfterBoot.delete(pid)) {
                endVm(pid);
              }

              const bootId = guest.hasBootId ? buildStubBootId(pid) : undefined;

              if (bootId !== undefined) {
                bootIds.set(paths.apiSocket, bootId);
              }

              return Promise.resolve({
                firecrackerVersion: 'v1.17.0',
                agentVersion: agent.version,
                timings: {},
                bootId,
                guestSteps: guest.bootSteps,
                ...(resets.get(group.vmId) === true && { identityReset: guest.identityReset }),
              });
            })
            .exhaustive(),
        ),
      reidentifyGuest: (paths, request) =>
        runCall('reidentifyGuest', () => {
          const answered = reidentifyGuest(
            paths.apiSocket,
            request,
            findServing(paths)?.control?.endOldBoot,
          );

          if (answered === undefined) {
            // an agent before 0.22.0 answers UNKNOWN_OP, and the request layer says it is outdated
            throw buildAgentOutdatedError('reidentify');
          }

          return Promise.resolve({
            answeredBootId: answered,
            pingedBootId: bootIds.get(paths.apiSocket),
          });
        }),
      waitForParkedGuest: () =>
        runCall('waitForParkedGuest', async () => {
          if ((await chooseOutcome('parkedAgent')) !== 'ok') {
            throw new StubVmError('the parked agent never answered');
          }

          return { timings: {} };
        }),
      claimParkedGuest: (group, _paths, request) =>
        runCall('claimParkedGuest', async () => {
          const restore = restorePlanByVm.get(group.vmId);

          invariant(restore !== undefined, `VM ${group.vmId} is no boot template restore`);

          claimCounts.set(group.vmId, (claimCounts.get(group.vmId) ?? 0) + 1);

          if ((await chooseOutcome('claim')) !== 'ok') {
            // a VM that survives its kill leaves the failed restore's undo a survivor to find
            if ((await chooseOutcome('restoreKill')) !== 'ok') {
              survivors.add(readGroupPid(group));
            }

            throw new StubVmError('claim failed');
          }

          patchedDisks.set(group.vmId, request.diskPath);
          restoreResets.set(group.vmId, request.claim.isIdentityReset);

          restores.push({
            hostname: request.claim.hostname,
            isIdentityReset: request.claim.isIdentityReset,
            memFile: restore.memFile,
          });

          return {};
        }),
      pause: (group) =>
        runCall('pause', () => {
          const vm = vms.get(readGroupPid(group));

          if (vm !== undefined) {
            vm.state = 'Paused';
          }

          return Promise.resolve();
        }),
      checkMemory: () => {},

      // a woken guest that did not load huge pages tracks its dirty pages
      readDirtyTracking: (paths) =>
        runInGeneration(() => {
          const vmId = readGroupRecord(paths)?.vmId;
          const wakePlan = wakePlans[wakePlanByVm.get(vmId ?? '') ?? -1];

          return Promise.resolve(wakePlan !== undefined && wakePlan.hugePages !== '2M');
        }),
      copyMemoryBase: (paths, _target, cloneBase) =>
        runCall('copyMemoryBase', async () => {
          const vmId = readGroupRecord(paths)?.vmId ?? '';
          const pages = pagesByVm.get(vmId) ?? { hugePages: 'None', isServed: false };

          const isTrackingDirtyPages = await runner.readDirtyTracking(paths);

          const base = await writeSnapshotBase(
            {
              loadMachineConfig: () =>
                Promise.resolve({ hugePages: pages.hugePages, isTrackingDirtyPages }),
            },
            { isHandlerServing: pages.isServed, cloneBase },
          );

          return { snapshotType: base.type, timings: {} };
        }),
      writeMemory: (paths, target, snapshotType) =>
        runCall('writeMemory', async () => {
          snapshotTypes.push(snapshotType);

          const pid = findServingPid(paths);

          const outcome = await chooseOutcome('sleep');

          if (outcome === 'fail') {
            throw new StubVmError('snapshot failed');
          }

          if (outcome === 'die') {
            if (pid !== undefined) {
              endVm(pid);
            }

            throw new StubVmError('snapshot files lost after the kill');
          }

          mkdirSync(target.snapshotDir, { recursive: true });
          writeFileSync(target.vmstate, 'vmstate');
          writeFileSync(target.memFile, 'mem');

          // memory written over a folder that a guest resumed from is new memory again
          usedSnapshots.delete(dirname(target.memFile));

          if (pid !== undefined) {
            written.add(pid);
          }
        }),
      finishMemory: () => runCall('finishMemory', () => Promise.resolve({})),

      // the stand-in's guests run in no jail, and a test run may own no file but its own
      setupMemoryFiles: () => Promise.resolve(),
      commitMemory: () =>
        runCall('commitMemory', async () => {
          await readHold('commit');

          return {};
        }),
      describeFailure: (_paths, error) => ({ reason: getErrorMessage(error), logTail: 'log tail' }),
      releaseVm: () => runInGeneration(() => Promise.resolve()),
      removeJail: (paths) =>
        runCall('removeJail', () => {
          removedJails.push(paths.impId);

          return Promise.resolve();
        }),
      removeOrphanJails: (impIds) =>
        runInGeneration(() => {
          sweeps.push('jails');

          const removed = [...orphanJails].filter((impId) => !impIds.has(impId));

          for (const impId of removed) {
            orphanJails.delete(impId);
          }

          return Promise.resolve(removed);
        }),
      stopVm: (pid, _paths, graceful) =>
        runCall('stopVm', async () => {
          // the stop that a sleep ends with is no stop of the VM's own
          if (written.delete(pid)) {
            endVm(pid, true);

            return;
          }

          stopAttempts += 1;

          const outcome = await chooseOutcome('stop');

          if (survivors.has(pid) && alive.has(pid)) {
            throw new VmSurvivedError(pid);
          }

          if (outcome !== 'ok' && alive.has(pid)) {
            throw new StubVmError(`firecracker ${String(pid)} survived SIGKILL`);
          }

          endVm(pid);

          stops.push({ pid, graceful });
        }),
      probeVmAlive: (pid) => withGeneration(() => alive.has(pid)),

      readVmStartTicks: (pid) => withGeneration(() => (alive.has(pid) ? pid : null)),

      growDrive: (paths, diskBytes) =>
        runInGeneration(async () => {
          const outcome = await chooseOutcome('grow');

          if (outcome === 'die') {
            throw buildAgentOutdatedError('grow');
          }

          if (outcome !== 'ok') {
            throw new StubVmError('grow failed');
          }

          if (findServing(paths)?.control?.probeFrozen() === true) {
            throw new AgentError('FROZEN', 'the root filesystem is already frozen');
          }

          grows.push({ disk: paths.disk, diskBytes });
        }),
      probeAgentReady: () =>
        runInGeneration(async () => {
          const outcome = await chooseOutcome('agentReady');

          return outcome === 'ok';
        }),
      readGuestUptimeMs: () => runInGeneration(() => Promise.resolve(guest.uptimeMs)),

      readVmState: (paths) =>
        runInGeneration(async () => {
          const outcome = await chooseOutcome('vmState');

          return outcome === 'ok' ? (findServing(paths)?.state ?? null) : null;
        }),
      resumeVm: (pid, paths) =>
        runInGeneration(async () => {
          adoptedResumes.push(pid);

          if ((await chooseOutcome('resume')) !== 'ok') {
            throw new StubVmError('resume failed');
          }

          const vm = findServing(paths);

          if (vm !== undefined) {
            vm.state = 'Running';

            if (hooks.onUp !== null) {
              await startGuest(pid);
            }
          }
        }),
      readPid: (paths) => withGeneration(() => pidFiles.get(paths.pidFile) ?? null),
      listVms: () =>
        withGeneration(() =>
          [...vms]
            .filter(([pid]) => alive.has(pid))
            .map(([pid, vm]) => ({ pid, apiSocket: vm.apiSocket, owner: vm.owner })),
        ),
      readVmOwner: (pid) => withGeneration(() => vms.get(pid)?.owner ?? IMPD_OWNER),
      adoptVm: (paths, pid, jailUid) =>
        withGeneration(() => {
          const vm = vms.get(pid);

          if (
            !alive.has(pid) ||
            vm === undefined ||
            vm.apiSocket !== paths.apiSocket ||
            !isImpVm(vm.owner, paths.impId, jailUid)
          ) {
            return null;
          }

          // the ID lives on the disk, as a real group record's does, so a restart finds it
          const record = readGroupRecord(paths);
          const known = record?.vmm?.pid === pid ? record.vmId : buildVmId();

          writeStubVmId(paths, pid, known);

          return buildFirecrackerHandle(known);
        }),
      finishWake: (paths) =>
        runInGeneration(async () => {
          const outcome = await chooseOutcome('agentReady');

          if (outcome !== 'ok') {
            throw new StubVmError('the agent did not answer after the load');
          }

          return {
            agentVersion: agent.version,
            firecrackerVersion: 'v1.17.0',
            bootId: bootIds.get(paths.apiSocket),
          };
        }),

      createTemplateVm: (plan) =>
        runInGeneration(async () => {
          const outcome = await chooseOutcome('template');

          if (outcome !== 'ok') {
            throw new StubVmError('template build failed');
          }

          mkdirSync(plan.snapshotDir, { recursive: true });
          writeFileSync(plan.vmstate, 'vmstate');
          writeFileSync(plan.memFile, 'mem');

          templateBuilds.push({ vcpus: plan.vcpus, memoryMib: plan.memoryMib });
          buildPlans.push(plan);
        }, parkedBuild.resolve),

      readGuestMemory: (paths) =>
        runInGeneration(() => {
          const memory = readFakeGuestMemory(paths.directory);

          return Promise.resolve({
            pluggedMib: memory.pluggedMib,
            requestedMib: memory.requestedMib,
            totalMib: memory.baseMib + memory.pluggedMib,
            availableMib: memory.baseMib + memory.pluggedMib - memory.usedMib,
          });
        }),
      requestPluggedMib: (paths, mib) =>
        runInGeneration(async () => {
          if ((await chooseOutcome('plug')) !== 'ok') {
            throw new StubVmError('plug failed');
          }

          const memory = readFakeGuestMemory(paths.directory);

          memory.requestedMib = mib;
          memory.pluggedMib = Math.max(mib, Math.min(memory.pluggedMib, memory.unplugFloorMib));
        }),
      watchUffdHandler: (pid, paths) => {
        withGeneration(() => {
          handlerWatches.push({ pid, impId: paths.impId });
        });
      },
    };

    const startVm = async (plan: StubBootPlan): Promise<StubStartedVm> => {
      const handle = buildFirecrackerHandle(buildVmId());

      // a boot that fails is still a boot that was tried
      boots.push({ hostname: plan.hostname, isIdentityReset: plan.isIdentityReset });
      bootPlans.push(plan);
      recordedBoots.add(handle.vmId);

      const launched = await runner.launch({
        vmId: handle.vmId,
        paths: plan.paths,
        firecrackerBin: plan.firecrackerBin,
        cgroup: plan.cgroup,
        jail: plan.jail,
        readOnlyFiles: [plan.kernelPath, plan.systemDrivePath],
        hasPageHandler: false,
        purpose: 'boot',
      });

      await runner.configureBoot(launched.group, plan.paths, plan);
      await runner.resume(launched.group, plan.paths);

      const ready = await runner.waitForGuest(launched.group, plan.paths, { kind: 'boot' });

      return {
        pid: readGroupPid(launched.group),
        handle,
        hugePages: plan.hugePages ?? 'None',
        ...ready,
      };
    };

    const wakeVm = async (plan: StubWakePlan): Promise<StubStartedVm> => {
      const handle = buildFirecrackerHandle(buildVmId());
      const hasPageHandler = plan.hugePages === '2M';

      const launched = await runner.launch({
        vmId: handle.vmId,
        paths: plan.paths,
        firecrackerBin: plan.firecrackerBin,
        cgroup: plan.cgroup,
        jail: plan.jail,
        readOnlyFiles: plan.readOnlyFiles,
        hasPageHandler,
        purpose: 'wake',
      });

      const load = {
        vmstate: plan.vmstate,
        memFile: plan.memFile,
        ...(plan.hugePages !== undefined && { hugePages: plan.hugePages }),
      };

      await runner.loadMemory(launched.group, plan.paths, load);
      await runner.resume(launched.group, plan.paths);

      const ready = await runner.waitForGuest(launched.group, plan.paths, {
        kind: 'wake',
        hasPageHandler,
      });

      return {
        pid: readGroupPid(launched.group),
        handle,
        hugePages: plan.hugePages ?? 'None',
        ...ready,
      };
    };

    const sleepVm: StubVmRunner['sleepVm'] = async (pid, paths, cgroup, target) => {
      const group = readGroupRecord(paths);

      invariant(group !== null && group.vmm?.pid === pid, `no group of VM ${String(pid)}`);

      runner.checkMemory(paths);
      cgroup?.liftLimit();

      try {
        const base = await runner.copyMemoryBase(paths, target, null);

        await runner.pause(group, paths);
        await runner.writeMemory(paths, target, base.snapshotType);
      } catch (error) {
        await runner.resume(group, paths);

        cgroup?.applyLimit();
        throw error;
      }

      await runner.stopVm(pid, paths, false);

      return runner.commitMemory(paths, target);
    };

    const lifecycle: StubVmRunner = { ...runner, startVm, wakeVm, sleepVm };

    parkedBuilds.set(lifecycle, parkedBuild.promise);

    return lifecycle;
  };

  return {
    alive,
    agent,
    usedSnapshots,
    snapshotTypes,
    loads,
    vsockOverrides,
    resumes,
    adoptedResumes,
    patchedDisks,
    wakes,
    reidentifies,
    identityRuns,
    stops,
    grows,
    boots,
    templateBuilds,
    restores,
    bootPlans,
    attachments,
    tapCheck,
    clock,
    wakePlans,
    buildPlans,
    handlerWatches,
    restorePlans,
    claimCounts,
    wakeJails,
    removedJails,
    sweeps,
    orphanJails,

    guestMemory,

    startGeneration: (): StubVmRunner => {
      counter.generation += 1;

      return buildRunner(counter.generation);
    },

    whenTemplateBuildParks: (runner: VmRunner): Promise<void> =>
      parkedBuilds.get(runner) ?? Promise.reject(new Error('not a runner of this fake')),

    queue: (step: VmStep, ...outcomes: readonly VmOutcome[]) => {
      queues.set(step, [...(queues.get(step) ?? []), ...outcomes]);
    },

    clearQueues: () => {
      queues.clear();
    },

    hold: (step: VmStep): Hold => {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();

      holds.set(step, { gate, reached: reached.resolve });

      return {
        reached: reached.promise,
        release: () => {
          holds.delete(step);
          gate.resolve();
        },
      };
    },

    holdCall: (call: VmCall, moment: VmCallMoment): Hold => {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const key = `${call}:${moment}`;

      callHolds.set(key, { gate, reached: reached.resolve });

      return {
        reached: reached.promise,
        release: () => {
          callHolds.delete(key);
          gate.resolve();
        },
      };
    },

    countStopAttempts: (): number => stopAttempts,
    countHungCalls: (): number => waiting.hung,
    countParkedCalls: (): number => waiting.parked,

    releaseHangs: () => {
      hangs.gate.resolve();

      hangs.gate = Promise.withResolvers<void>();
    },

    setGuestUptime: (uptimeMs: number) => {
      guest.uptimeMs = uptimeMs;
    },

    // an agent that answers a reidentify with the boot ID it had, as one that changed nothing would
    setReidentifyKeepsBootId: (keepsBootId: boolean) => {
      identity.keepsBootId = keepsBootId;
    },

    // an agent whose version passes the check and that still answers a reidentify with UNKNOWN_OP
    setReidentifyRefused: (isRefused: boolean) => {
      identity.isRefused = isRefused;
    },

    setGuestBootId: (hasBootId: boolean) => {
      guest.hasBootId = hasBootId;
    },

    setGuestBootSteps: (steps: Readonly<Record<string, number>>) => {
      guest.bootSteps = steps;
    },

    setPageHandlerStats: (stats: Readonly<UffdStats>) => {
      guest.pageHandler = stats;
    },

    setIdentityReset: (result: 'ok' | 'failed' | undefined) => {
      guest.identityReset = result;
    },

    setPace: (pace: (step: VmStep) => Promise<void>) => {
      pacer.pace = pace;
    },

    spawnOrphan: (
      orphan: {
        readonly paths: Readonly<ImpVmPaths>;
        readonly state?: InstanceState;
        readonly pidFile?: boolean;
        readonly owner?: VmOwner;

        // writes the group record that a VM impd started has
        readonly vmId?: string;

        // what that VM's NIC attached to; it needs the VM ID
        readonly attachment?: {
          readonly netns: string | null;
          readonly tap: string | null;
        };
      } | null = null,
    ): number => {
      const pid = startPid();

      alive.add(pid);

      if (orphan !== null) {
        setVm(pid, orphan.paths, orphan.state ?? 'Running', orphan.owner);

        if (orphan.pidFile ?? true) {
          pidFiles.set(orphan.paths.pidFile, pid);
        }

        if (orphan.vmId !== undefined) {
          writeStubVmId(orphan.paths, pid, orphan.vmId);

          if (orphan.attachment !== undefined) {
            attachments.set(orphan.vmId, orphan.attachment);
          }
        }
      }

      return pid;
    },

    setOwner: (pid: number, owner: VmOwner) => {
      const vm = vms.get(pid);

      if (vm !== undefined) {
        vm.owner = owner;
      }
    },

    readState: (pid: number): InstanceState | undefined => vms.get(pid)?.state,

    // the pid that a VM had, live or not
    findStartedPid: (vmId: string): number | null =>
      [...vmIds].find(([, id]) => id === vmId)?.[0] ?? null,

    hooks,

    // where the agent of the latest VM of an imp listens
    findVsockPath: (impId: string): string | null => vsockPaths.get(impId) ?? null,

    // plays the guest agent of the latest VM of an imp, where that VM's agent listens
    startGuestAgent: (
      impId: string,
      handler: StubAgentHandler,
      stack: Readonly<AsyncDisposableStack>,
    ) => {
      const vsockPath = vsockPaths.get(impId);

      invariant(vsockPath !== undefined, `imp ${impId} has no VM to host a guest`);

      return startStubAgent(vsockPath, handler, { stack });
    },

    findMemoryPid,
    findMappedPoolMib: (vmID: string) => {
      const pid = findMemoryPid(vmID);
      const recorded = pid === null ? undefined : vmIds.get(pid);

      return pid === null || pagesByVm.get(recorded ?? '')?.hugePages === '2M' ? null : 0;
    },

    // the pid of the live VM that a handle names
    findPid: (vmId: string): number | null =>
      [...vmIds].find(([pid, id]) => id === vmId && alive.has(pid))?.[0] ?? null,
  };
}

function requireStubGroup(paths: Readonly<ImpVmPaths>): GroupRecord {
  const record = readGroupRecord(paths);

  invariant(record !== null, `imp ${paths.impId} has no group record`);

  return record;
}

async function runBeforeUp<Launched extends { readonly group: GroupRecord }>(
  launched: Promise<Launched>,
  startGuest: (pid: number) => Promise<void>,
): Promise<Launched> {
  const value = await launched;

  await startGuest(readGroupPid(value.group));

  return value;
}

function readGroupPid(group: Readonly<GroupRecord>): number {
  invariant(group.vmm !== null, 'the group has no VMM');

  return group.vmm.pid;
}

// the stage that production writes as a VM moves through its wake
function setStubStage(paths: Readonly<ImpVmPaths>, stage: NonNullable<GroupRecord['stage']>): void {
  writeGroupRecord(paths, { ...requireStubGroup(paths), stage });
}
