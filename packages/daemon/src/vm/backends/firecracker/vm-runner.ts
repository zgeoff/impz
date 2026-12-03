import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import { buildNetnsPath } from '../../../host-net/net/constants';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { sendGrow, sendPing, sendResumed } from '../../agent-client/send-agent-request';
import { waitForAgent } from '../../agent-client/wait-for-agent';
import type { VmHandle } from '../../imps-contract/vm-handle';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { adoptGroup } from './adopt-group';
import { buildBootArgs } from './build-boot-args';
import { buildGroupNamedFailure } from './build-group-named-failure';
import { commitVmMemory } from './commit-vm-memory';
import { copyMemoryBase } from './copy-memory-base';
import { createGroupIndex } from './create-group-index';
import type { GroupIndex } from './create-group-index';
import { createGroupLaunch } from './create-group-launch';
import type { GroupLaunch } from './create-group-launch';
import type { Jails } from './create-jails';
import { createTemplateVm, loadTemplateVm } from './create-template-vm';
import type { TemplateBuildPlan, TemplateRestorePlan } from './create-template-vm';
import { createUffdWatch } from './create-uffd-watch';
import { createVmStopper } from './create-vm-stopper';
import { createVsockDial } from './create-vsock-dial';
import { createFirecrackerClient } from './firecracker-client';
import type {
  CreateFirecrackerClient,
  HotplugState,
  HugePages,
  InstanceState,
  LoadOptions,
} from './firecracker-client';
import { readGroupRecord } from './group-record';
import type { GroupRecord } from './group-record';
import { pickResumeAction } from './pick-resume-action';
import { requireReadableMemory } from './require-readable-memory';
import { BLOCK_MIB, SLOT_MIB, getRegionMib } from './resolve-max-memory-mib';
import { VM_DEVICES, createMarks, setupVm } from './setup-vm';
import type { FoundVm, VmOwner } from './start-firecracker';
import {
  buildFirecrackerCommand,
  listFirecrackers,
  probeProcessAlive,
  readLogTail,
  readPidFile,
  readVmOwner,
  startFirecracker,
} from './start-firecracker';
import {
  explainUffdFailure,
  readHandlerState,
  removeUffdFiles,
  requireHandlerBin,
  startUffdHandler,
  stopUffdHandler,
} from './start-uffd-handler';
import type { UffdStats } from './start-uffd-handler';
import type {
  BootConfig,
  GuestExpectation,
  GuestReady,
  LaunchPlan,
  LoadPlan,
  MemoryBase,
  ProcessGroup,
  StepTimings,
} from './types';
import { waitForGuest } from './wait-for-guest';
import { writeVmMemory } from './write-vm-memory';

const UFFD_WATCH_INTERVAL_MS = 100;

// a wake that finds its memory file cold reads each 2 MiB block in about
// 11 ms on ZFS, so a guest of 2 GiB can take 12 s to answer; a wake that runs
// out of time boots cold and loses the guest's memory
const WAKE_AGENT_DEADLINE_MS = VM_DEADLINES.agentMs;

// the memory controller asks every 500 ms: a VM that does not answer soon is
// asked again on the next tick
const GUEST_MEMORY_TIMEOUTS = { requestMs: 1000, snapshotMs: 1000 };

// a sleep asks under the imp's lock: a wedged agent must not hold it long
const UPTIME_PING_TIMEOUT_MS = 250;

export interface GuestMemory extends HotplugState {
  readonly totalMib: number;
  readonly availableMib: number;
}

export interface StartedVm {
  readonly pid: number;
  readonly handle: VmHandle;
  readonly hugePages: HugePages;
  readonly firecrackerVersion: string;
  readonly agentVersion: string;
  readonly timings: Readonly<Record<string, number>>;
  readonly guestSteps?: Readonly<Record<string, number>> | undefined;
  readonly identityReset?: string | undefined;
  readonly bootId?: string | undefined;
  readonly pageHandler?: UffdStats | undefined;
}

interface FinishedWake {
  readonly agentVersion: string;
  readonly firecrackerVersion: string;
  readonly bootId?: string | undefined;
}

export interface VmRunner {
  // The steps of a VM's lifecycle. Each takes the group that launch returned and the VM's paths.
  readonly launch: (
    plan: LaunchPlan,
  ) => Promise<{ readonly group: ProcessGroup; readonly timings: StepTimings }>;
  readonly configureBoot: (
    group: ProcessGroup,
    paths: ImpVmPaths,
    config: BootConfig,
  ) => Promise<void>;
  readonly loadMemory: (group: ProcessGroup, paths: ImpVmPaths, plan: LoadPlan) => Promise<void>;

  // seals the jail, then starts a launched VM or resumes a loaded or paused one; does nothing for
  // one that runs
  readonly resume: (group: ProcessGroup, paths: ImpVmPaths) => Promise<void>;
  readonly waitForGuest: (
    group: ProcessGroup,
    paths: ImpVmPaths,
    expect: GuestExpectation,
  ) => Promise<GuestReady>;

  // refuses a VM whose page handler is gone, and changes nothing
  readonly checkMemory: (paths: ImpVmPaths) => void;

  // makes the files of the snapshot and copies its base into them, while the guest runs
  readonly copyMemoryBase: (paths: ImpVmPaths, target: SnapshotPaths) => Promise<MemoryBase>;
  readonly pause: (group: ProcessGroup, paths: ImpVmPaths) => Promise<void>;

  // snapshots a paused VM into the files that copyMemoryBase made
  readonly writeMemory: (
    paths: ImpVmPaths,
    target: SnapshotPaths,
    snapshotType: MemoryBase['snapshotType'],
  ) => Promise<void>;

  // puts the snapshot in place of the target, once the VM is stopped
  readonly commitMemory: (paths: ImpVmPaths, target: SnapshotPaths) => Promise<StepTimings>;

  // why a boot or a wake failed, read before the stop removes what explains it
  readonly describeFailure: (
    paths: ImpVmPaths,
    error: unknown,
    kind: 'boot' | 'wake',
  ) => { readonly reason: string; readonly logTail: string };

  // stopVm and releaseVm leave the group record in place, for the caller to remove once nothing of
  // the VM is left; releaseVm also stops the page handler
  // isStray leaves the page handler alone: it serves the VM that the record names
  readonly stopVm: (
    pid: number,
    paths: ImpVmPaths,
    graceful: boolean,
    isStray?: boolean,
  ) => Promise<void>;
  readonly releaseVm: (paths: ImpVmPaths) => Promise<void>;
  readonly removeJail: (paths: ImpVmPaths) => Promise<void>;
  readonly removeOrphanJails: (impIds: ReadonlySet<string>) => Promise<string[]>;
  readonly probeVmAlive: (pid: number, paths: ImpVmPaths) => boolean;
  readonly readVmStartTicks: (pid: number) => number | null;
  readonly probeAgentReady: (paths: ImpVmPaths, deadlineMs?: number) => Promise<boolean>;
  readonly readGuestUptimeMs: (paths: ImpVmPaths) => Promise<number | null>;
  readonly growDrive: (paths: ImpVmPaths, diskBytes: number) => Promise<void>;
  readonly readVmState: (paths: ImpVmPaths) => Promise<InstanceState | null>;
  readonly resumeVm: (pid: number, paths: ImpVmPaths) => Promise<void>;
  readonly readPid: (paths: ImpVmPaths) => number | null;
  readonly listVms: () => readonly FoundVm[];
  readonly readVmOwner: (pid: number) => VmOwner;
  readonly finishWake: (paths: ImpVmPaths) => Promise<FinishedWake>;
  readonly createTemplateVm: (plan: TemplateBuildPlan) => Promise<void>;
  readonly loadTemplateVm: (plan: TemplateRestorePlan) => Promise<StartedVm>;
  readonly readGuestMemory: (paths: ImpVmPaths) => Promise<GuestMemory>;
  readonly requestPluggedMib: (paths: ImpVmPaths, mib: number) => Promise<void>;

  // the handle of a VM that an older impd started, which gets a group record when it has none; null
  // when no process of the imp's own serves the socket
  readonly adoptVm: (paths: ImpVmPaths, pid: number, jailUid: number | null) => VmHandle | null;

  // a VM that impd did not start in this run, such as one it adopts
  readonly watchUffdHandler: (pid: number, paths: ImpVmPaths) => void;
}

export interface VmRunnerOptions {
  readonly mergeWrapper?: string | null;
  readonly uffdHandlerBin?: string | null;
  readonly sendUptimePing?: typeof sendPing;
  readonly procRoot?: string;
  readonly createClient?: CreateFirecrackerClient;
  readonly readFile: (path: string) => Buffer;
  readonly clock?: Pick<Clock, 'now' | 'sleep'>;
  readonly groups?: GroupIndex;
}

export function createVmRunner(jails: Jails, options: Readonly<VmRunnerOptions>): VmRunner {
  const mergeWrapper = options.mergeWrapper ?? null;
  const sendUptimePing = options.sendUptimePing ?? sendPing;
  const procRoot = options.procRoot ?? '/proc';
  const createClient = options.createClient ?? createFirecrackerClient;
  const readFile = options.readFile;
  const uffdHandlerBin = options.uffdHandlerBin ?? null;
  const clock = options.clock ?? systemClock;
  const groups = options.groups ?? createGroupIndex(null);

  const uffdWatch = createUffdWatch({
    probeVmAlive: (pid, paths) => probeProcessAlive(pid, paths.apiSocket, procRoot),
    readHandlerState: (paths) => readHandlerState(paths, procRoot),
    stopPid,
    startTimer: (tick) => {
      const timer = setInterval(tick, UFFD_WATCH_INTERVAL_MS);

      timer.unref();

      return () => {
        clearInterval(timer);
      };
    },
  });

  const templates = { mergeWrapper, createClient, uffdHandlerBin, uffdWatch, groups };

  // The record goes after the mounts, so a failed release leaves it for the retry. A stray process
  // on the imp's socket is no VM of the record, and its stop leaves the mounts of the VM that the
  // record names. A stop that the runtime asks for keeps the record for the runtime to remove.
  const removeVmMounts = async (
    paths: ImpVmPaths,
    stoppedPid?: number,
    isRecordKept = false,
  ): Promise<void> => {
    const vmm = readGroupRecord(paths)?.vmm;

    const isOtherVmRunning =
      stoppedPid !== undefined &&
      vmm !== null &&
      vmm !== undefined &&
      vmm.pid !== stoppedPid &&
      probeProcessAlive(vmm.pid, paths.apiSocket, procRoot);

    if (isOtherVmRunning) {
      return;
    }

    await jails.release(paths.impId);

    if (!isRecordKept) {
      groups.remove(paths);
    }
  };

  const setupVmCommand = async (plan: Readonly<LaunchPlan>): Promise<readonly string[]> => {
    if (plan.jail !== null) {
      return jails.prepare({
        impId: plan.paths.impId,
        user: plan.jail,
        paths: plan.paths,
        readOnlyFiles: plan.readOnlyFiles,
        netns: plan.netns ?? null,
      });
    }

    await jails.sweepRunDir(plan.paths);

    return buildFirecrackerCommand(plan.firecrackerBin, plan.paths.apiSocket);
  };

  const startVmProcess = async (
    plan: Readonly<LaunchPlan>,
    group: GroupLaunch,
  ): Promise<number> => {
    const paths = plan.paths;

    try {
      const argv = await setupVmCommand(plan);

      removeUffdFiles(paths);

      // with the jailer, the jailer joins the namespace
      const netns = plan.jail === null ? (plan.netns ?? null) : null;

      return await startFirecracker(argv, paths, plan.cgroup?.procsPath ?? null, {
        mergeWrapper,
        netnsPath: netns === null ? null : buildNetnsPath(netns),
        group,
      });
    } catch (error) {
      // the release can find a survivor of its own, and it outranks the start's error
      const failure = await removeVmMounts(paths).then(
        () => error,
        (releaseError: unknown) => releaseError,
      );

      throw buildGroupNamedFailure(failure, group.handle.vmId);
    }
  };

  const requireRecord = (vmId: string): GroupRecord => {
    const record = groups.read(vmId);

    if (record === null) {
      throw new Error(`no group ${vmId} is known`);
    }

    return record;
  };

  const setStage = (
    vmId: string,
    paths: ImpVmPaths,
    stage: NonNullable<GroupRecord['stage']>,
  ): void => {
    groups.write(paths, { ...requireRecord(vmId), stage });
  };

  const bootVersions = new Map<string, string>();

  const stopper = createVmStopper({ procRoot, removeVmMounts });
  const stopVmNow = stopper.stopVmNow;
  const stopVm = stopper.stopVm;

  return {
    launch: async (plan) => {
      const timer = createMarks();
      const setMark = timer.setMark;

      const group = createGroupLaunch(groups, plan.paths, {
        vmId: plan.vmId,
        jailUid: plan.jail?.uid ?? null,
        isJailed: plan.jail !== null,
      });

      const pid = await startVmProcess(plan, group);

      setMark('spawn');

      if (plan.hasPageHandler) {
        const handlerPid = await startUffdHandler({
          handlerBin: requireHandlerBin(uffdHandlerBin),
          paths: plan.paths,
          memFile: plan.paths.memFile,
          jail: plan.jail,
          cgroup: plan.cgroup,
        });

        group.setPageHandler(handlerPid);
        uffdWatch.watch(pid, plan.paths);

        setMark('handler');
      }

      setStage(plan.vmId, plan.paths, 'launched');

      return { group: requireRecord(plan.vmId), timings: timer.marks };
    },
    configureBoot: async (_group, paths, config) => {
      const api = createClient(paths.apiSocket);

      const configure = async (): Promise<void> => {
        await setupVm(api, {
          kernelPath: config.kernelPath,
          bootArgs: buildBootArgs(config),
          vcpus: config.vcpus,
          memoryMib: config.memoryMib,
          hugePages: config.hugePages ?? 'None',
          diskPath: paths.disk,
          systemDrivePath: config.systemDrivePath,
          vsockPath: paths.vsockSocket,
          tap: config.tap ?? config.address.tap,
          guestMac: config.address.guestMac,
        });

        const regionMib = getRegionMib(config.memoryMib, config.maxMemoryMib);

        if (regionMib > 0) {
          await api.putHotplugMemory({
            totalSizeMib: regionMib,
            slotSizeMib: SLOT_MIB,
            blockSizeMib: BLOCK_MIB,
          });
        }
      };

      // a boot starts the guest only once the API answers GET /version too. Promise.all holds both
      // rejections: a version read left to fail on its own after the setup threw would end impd as
      // an unhandled one
      const [firecrackerVersion] = await Promise.all([api.readVersion(), configure()]);

      bootVersions.set(paths.apiSocket, firecrackerVersion);
    },
    loadMemory: async (group, paths, plan) => {
      const isUffd = plan.hugePages === '2M';

      // a guest that a namespace holds has its NIC on the namespace's tap, whatever tap the snapshot
      // named
      const overrides =
        plan.tap === undefined
          ? {}
          : { overrides: { ifaceId: VM_DEVICES.iface, hostDevName: plan.tap } };

      // the load binds the vsock socket, so the jail's seal waits for the load
      // and lands before the guest runs; KVM's dirty log maps a 2 MiB guest
      // in 4 KiB pages, which takes away what its huge pages gain
      const loadOptions: LoadOptions = isUffd
        ? { resumeVm: false, uffdSocket: paths.uffdSocket, hugePages: '2M', ...overrides }
        : {
            resumeVm: false,
            isTrackingDirtyPages: true,
            ...(plan.hugePages === 'None' && { hugePages: 'None' }),
            ...overrides,
          };

      await createClient(paths.apiSocket).loadSnapshot(
        { snapshotPath: paths.vmstate, memFilePath: paths.memFile },
        loadOptions,
      );

      setStage(group.vmId, paths, 'loaded');
    },
    resume: async (group, paths) => {
      const record = requireRecord(group.vmId);
      const api = createClient(paths.apiSocket);

      // A record without a stage is one that an older impd started, and a launched one may have
      // loaded before its stage said so: Firecracker says how far it got.
      const state =
        record.stage === undefined || record.stage === 'launched'
          ? await api.readInstanceState()
          : null;

      const action = pickResumeAction(record.stage, state);

      if (action.call === null) {
        return;
      }

      if (action.isSealNeeded) {
        jails.removeUffdDevice(paths.impId);
        jails.seal(paths, requireVmmPid(record));
      }

      await (action.call === 'start' ? api.instanceStart() : api.resume());

      setStage(group.vmId, paths, 'started');
    },
    waitForGuest: (_group, paths, expect) =>
      waitForGuest({ createClient, clock, readFile, bootVersions }, paths, expect),
    checkMemory: (paths) => {
      requireReadableMemory(paths, procRoot);
    },
    copyMemoryBase: (paths, target) =>
      copyMemoryBase({ createClient, procRoot }, { paths, target }),
    pause: async (group, paths) => {
      // a pause that times out may still land, so the stage says paused before the call
      setStage(group.vmId, paths, 'paused');

      await createClient(paths.apiSocket).pause();
    },
    writeMemory: (paths, target, snapshotType) =>
      writeVmMemory(createClient, { paths, target, snapshotType }),
    commitMemory: (paths, target) => commitVmMemory(paths, target),
    describeFailure: (paths, error, kind) =>
      kind === 'boot'
        ? { reason: getErrorMessage(error), logTail: readLogTail(paths.logFile) }
        : {
            reason: explainUffdFailure(paths, procRoot, getErrorMessage(error)),
            logTail: readLogTail(paths.logFile, 5),
          },
    stopVm,
    releaseVm: async (paths) => {
      const failures: unknown[] = [];

      // the handler gets its stop whether or not the mounts release
      await removeVmMounts(paths, undefined, true).catch((error: unknown) => {
        failures.push(error);
      });

      await stopUffdHandler(paths, procRoot, readGroupRecord(paths)?.pageHandler).catch(
        (error: unknown) => {
          failures.push(error);
        },
      );

      if (failures.length > 0) {
        throw failures.find((failure) => failure instanceof VmSurvivedError) ?? failures[0];
      }
    },
    removeJail: (paths) => jails.remove(paths.impId),
    removeOrphanJails: jails.removeOrphans,
    growDrive: async (paths, diskBytes) => {
      await createClient(paths.apiSocket).patchDrive(VM_DEVICES.drives.rootfs, paths.disk);
      await sendGrow(createVsockDial(paths), diskBytes);
    },
    readGuestMemory: async (paths) => {
      const api = createClient(paths.apiSocket, GUEST_MEMORY_TIMEOUTS);

      const [hotplug, stats] = await Promise.all([api.readHotplugMemory(), api.readBalloonStats()]);

      return { ...hotplug, ...stats };
    },
    requestPluggedMib: async (paths, mib) => {
      await createClient(paths.apiSocket, GUEST_MEMORY_TIMEOUTS).patchHotplugMemory(mib);
    },
    probeVmAlive: (pid, paths) => probeProcessAlive(pid, paths.apiSocket, procRoot),
    readVmStartTicks: (pid) => readStartTicks(pid, procRoot),
    probeAgentReady: async (paths, deadlineMs = 2000) => {
      try {
        await waitForAgent(createVsockDial(paths), { deadlineMs });

        return true;
      } catch {
        return false;
      }
    },
    readGuestUptimeMs: async (paths) => {
      try {
        const answer = await sendUptimePing(createVsockDial(paths), UPTIME_PING_TIMEOUT_MS);

        return answer.uptimeMs ?? null;
      } catch {
        return null;
      }
    },
    readVmState: async (paths) => {
      try {
        return await createClient(paths.apiSocket).readInstanceState();
      } catch {
        return null;
      }
    },
    resumeVm: async (pid, paths) => {
      // a wake cut short between the load and its seal: seal before the guest
      // runs, and kill a VM that left anything in run/
      try {
        jails.removeUffdDevice(paths.impId);
        jails.seal(paths, pid);
      } catch (error) {
        await stopVmNow(pid, paths);

        throw error;
      }

      await createClient(paths.apiSocket).resume();
    },
    readPid: (paths) => readPidFile(paths.pidFile),
    listVms: () => listFirecrackers(procRoot),
    readVmOwner: (pid) => readVmOwner(pid, procRoot),
    finishWake: async (paths) => {
      const ping = await waitForAgent(createVsockDial(paths), {
        deadlineMs: WAKE_AGENT_DEADLINE_MS,
        attemptMs: 200,
        clock,
      });

      await sendResumed(createVsockDial(paths), Date.now());

      const firecrackerVersion = await createClient(paths.apiSocket).readVersion();

      return { agentVersion: ping.version, firecrackerVersion, bootId: ping.bootId };
    },
    createTemplateVm: (plan) => createTemplateVm(plan, jails, templates),
    loadTemplateVm: (plan) => loadTemplateVm(plan, jails, templates),
    adoptVm: (paths, pid, jailUid) => adoptGroup(groups, paths, { pid, jailUid }, procRoot),
    watchUffdHandler: uffdWatch.watch,
  };
}

function requireVmmPid(record: GroupRecord): number {
  if (record.vmm === null) {
    throw new Error(`group ${record.vmId} has no firecracker process`);
  }

  return record.vmm.pid;
}
