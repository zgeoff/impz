import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { systemClock } from '@zgeoff/std';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { sendGrow, sendPing, sendResumed } from '../../agent-client/send-agent-request';
import { waitForAgent } from '../../agent-client/wait-for-agent';
import { buildVmId } from '../../imps-contract/vm-handle';
import type { VmHandle } from '../../imps-contract/vm-handle';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { SnapshotPaths } from '../../storage/build-imp-paths';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { adoptGroup } from './adopt-group';
import { buildBootArgs } from './build-boot-args';
import type { VmPlan } from './build-boot-args';
import { buildGroupNamedFailure } from './build-group-named-failure';
import type { ImpCgroup } from './cpu-cgroups';
import { createGroupIndex } from './create-group-index';
import type { GroupIndex } from './create-group-index';
import { createGroupLaunch } from './create-group-launch';
import type { GroupLaunch } from './create-group-launch';
import type { JailUser, Jails } from './create-jails';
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
import { BLOCK_MIB, SLOT_MIB, getRegionMib } from './resolve-max-memory-mib';
import { runVmSleep } from './run-vm-sleep';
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
  waitForExit,
} from './start-firecracker';
import {
  explainUffdFailure,
  readHandlerState,
  readUffdStats,
  removeUffdFiles,
  requireHandlerBin,
  startUffdHandler,
  stopUffdHandler,
} from './start-uffd-handler';
import type { UffdStats } from './start-uffd-handler';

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

interface WakePlan {
  readonly firecrackerBin: string;
  readonly paths: ImpVmPaths;
  readonly cgroup: ImpCgroup | null;
  readonly jail: JailUser | null;
  readonly readOnlyFiles: readonly string[];

  // 2M restores through a page handler, None restores a 2 MiB snapshot on the
  // host's pages, and a plan without it restores on the page size the snapshot
  // recorded
  readonly hugePages?: HugePages;
}

interface FinishedWake {
  readonly agentVersion: string;
  readonly firecrackerVersion: string;
  readonly bootId?: string | undefined;
}

export interface VmRunner {
  readonly startVm: (plan: VmPlan) => Promise<StartedVm>;
  readonly sleepVm: (
    pid: number,
    paths: ImpVmPaths,
    cgroup: ImpCgroup | null,
    target: SnapshotPaths,
  ) => Promise<Readonly<Record<string, number>>>;
  readonly wakeVm: (plan: WakePlan) => Promise<StartedVm>;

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

  const setupVmCommand = async (
    bin: string,
    paths: ImpVmPaths,
    jail: JailUser | null,
    readOnlyFiles: readonly string[],
  ): Promise<readonly string[]> => {
    if (jail !== null) {
      return jails.prepare({ impId: paths.impId, user: jail, paths, readOnlyFiles });
    }

    await jails.sweepRunDir(paths);

    return buildFirecrackerCommand(bin, paths.apiSocket);
  };

  const startVmProcess = async (
    command: () => Promise<readonly string[]>,
    paths: ImpVmPaths,
    cgroup: ImpCgroup | null,
    group: GroupLaunch,
  ): Promise<number> => {
    try {
      const argv = await command();

      removeUffdFiles(paths);

      return await startFirecracker(argv, paths, cgroup?.procsPath ?? null, {
        mergeWrapper,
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

  const stopper = createVmStopper({ procRoot, removeVmMounts });
  const stopVmNow = stopper.stopVmNow;
  const stopVm = stopper.stopVm;

  return {
    startVm: async (plan) => {
      const timer = createMarks();
      const setMark = timer.setMark;

      const readArgv = () =>
        setupVmCommand(plan.firecrackerBin, plan.paths, plan.jail, [
          plan.kernelPath,
          plan.systemDrivePath,
        ]);

      const group = createGroupLaunch(groups, plan.paths, {
        vmId: buildVmId(),
        jailUid: plan.jail?.uid ?? null,
        isJailed: plan.jail !== null,
      });

      const pid = await startVmProcess(readArgv, plan.paths, plan.cgroup, group);

      setMark('spawn');

      try {
        const api = createClient(plan.paths.apiSocket);

        const configure = async (): Promise<void> => {
          await setupVm(api, {
            kernelPath: plan.kernelPath,
            bootArgs: buildBootArgs(plan),
            vcpus: plan.vcpus,
            memoryMib: plan.memoryMib,
            hugePages: plan.hugePages ?? 'None',
            diskPath: plan.paths.disk,
            systemDrivePath: plan.systemDrivePath,
            vsockPath: plan.paths.vsockSocket,
            tap: plan.address.tap,
            guestMac: plan.address.guestMac,
          });

          const regionMib = getRegionMib(plan.memoryMib, plan.maxMemoryMib);

          if (regionMib > 0) {
            await api.putHotplugMemory({
              totalSizeMib: regionMib,
              slotSizeMib: SLOT_MIB,
              blockSizeMib: BLOCK_MIB,
            });
          }
        };

        // Promise.all holds both rejections: a version read left to fail on
        // its own after the setup threw would end impd as an unhandled one
        const [firecrackerVersion] = await Promise.all([api.readVersion(), configure()]);

        setMark('configure');

        jails.removeUffdDevice(plan.paths.impId);
        jails.seal(plan.paths, pid);

        await api.instanceStart();

        setMark('instanceStart');

        const ping = await waitForAgent(createVsockDial(plan.paths), {
          deadlineMs: VM_DEADLINES.agentMs,
        });

        setMark('agent');

        return {
          pid,
          handle: group.handle,
          hugePages: plan.hugePages ?? 'None',
          firecrackerVersion,
          agentVersion: ping.version,
          timings: timer.marks,
          guestSteps: Object.fromEntries(
            ping.bootSteps.map((bootStep) => [bootStep.name, bootStep.ms]),
          ),
          identityReset: ping.identityReset,
          bootId: ping.bootId,
        };
      } catch (error) {
        await stopVmNow(pid, plan.paths);

        // the disk stays open until the process is gone: a retry must not
        // put a second VM on it
        await waitForExit(pid, plan.paths.apiSocket, VM_DEADLINES.killMs, { procRoot });

        const reason = getErrorMessage(error);

        throw new Error(`boot failed: ${reason}\n${readLogTail(plan.paths.logFile)}`, {
          cause: error,
        });
      }
    },
    sleepVm: (pid, paths, cgroup, target) =>
      runVmSleep({ createClient, procRoot, stopVmNow }, { pid, paths, cgroup, target }),
    wakeVm: async (plan) => {
      const timer = createMarks();
      const setMark = timer.setMark;

      plan.cgroup?.liftLimit();

      // a stale vsock socket fails Firecracker's snapshot load, and the spawn
      // removes it
      const readArgv = () =>
        setupVmCommand(plan.firecrackerBin, plan.paths, plan.jail, plan.readOnlyFiles);

      const group = createGroupLaunch(groups, plan.paths, {
        vmId: buildVmId(),
        jailUid: plan.jail?.uid ?? null,
        isJailed: plan.jail !== null,
      });

      const pid = await startVmProcess(readArgv, plan.paths, plan.cgroup, group).catch(
        (error: unknown) => {
          plan.cgroup?.applyLimit();
          throw error;
        },
      );

      setMark('spawn');

      try {
        const api = createClient(plan.paths.apiSocket);
        const isUffd = plan.hugePages === '2M';

        if (isUffd) {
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

        // the load binds the vsock socket, so the jail's seal waits for the load
        // and lands before the guest runs; KVM's dirty log maps a 2 MiB guest
        // in 4 KiB pages, which takes away what its huge pages gain
        const loadOptions: LoadOptions = isUffd
          ? { resumeVm: false, uffdSocket: plan.paths.uffdSocket, hugePages: '2M' }
          : {
              resumeVm: false,
              isTrackingDirtyPages: true,
              ...(plan.hugePages === 'None' && { hugePages: 'None' }),
            };

        await api.loadSnapshot(
          { snapshotPath: plan.paths.vmstate, memFilePath: plan.paths.memFile },
          loadOptions,
        );

        jails.removeUffdDevice(plan.paths.impId);
        jails.seal(plan.paths, pid);

        await api.resume();

        plan.cgroup?.applyLimit();
        setMark('load');

        // a ping sent while the guest resumes can hang: retry it soon
        const ping = await waitForAgent(createVsockDial(plan.paths), {
          deadlineMs: WAKE_AGENT_DEADLINE_MS,
          attemptMs: 200,
          clock,
        });

        setMark('agent');

        await sendResumed(createVsockDial(plan.paths), Date.now());

        const firecrackerVersion = await api.readVersion();

        setMark('resumed');

        return {
          pid,
          handle: group.handle,
          hugePages: plan.hugePages ?? 'None',
          firecrackerVersion,
          agentVersion: ping.version,
          timings: timer.marks,
          bootId: ping.bootId,
          ...(isUffd && { pageHandler: readUffdStats(plan.paths, readFile) }),
        };
      } catch (error) {
        const reason = explainUffdFailure(plan.paths, procRoot, getErrorMessage(error));
        const failures: unknown[] = [];

        // the record stays until nothing of the group is left, since it names what a later stop tries
        const exited = await stopVmNow(pid, plan.paths, true).catch((stopError: unknown) => {
          failures.push(stopError);

          return true;
        });

        if (!exited) {
          failures.push(new VmSurvivedError(pid));
        }

        await stopUffdHandler(plan.paths, procRoot, readGroupRecord(plan.paths)?.pageHandler).catch(
          (stopError: unknown) => {
            failures.push(stopError);
          },
        );

        plan.cgroup?.applyLimit();

        // a VM that will not die may hold the disk, so the wake does not fail into a cold boot, and
        // the error carries the group's ID whichever process survived
        const survivor = failures.find((failure) => failure instanceof VmSurvivedError);

        if (survivor !== undefined) {
          throw new VmSurvivedError(
            survivor.pid,
            `wake failed: ${reason}; ${survivor.message}`,
            group.handle.vmId,
          );
        }

        if (failures.length > 0) {
          throw failures[0];
        }

        groups.remove(plan.paths);

        throw new Error(`wake failed: ${reason}\n${readLogTail(plan.paths.logFile, 5)}`, {
          cause: error,
        });
      }
    },
    stopVm,
    releaseVm: async (paths) => {
      await removeVmMounts(paths, undefined, true);
      await stopUffdHandler(paths, procRoot, readGroupRecord(paths)?.pageHandler);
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
