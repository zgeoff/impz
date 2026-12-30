import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import { buildNetnsPath } from '../../../host-net/net/constants';
import { IMPD_USER } from '../../../platform/process/impd-user';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { writeToDisk } from '../../../platform/process/write-file-durably';
import { sendPing } from '../../agent-client/send-agent-request';
import { waitForAgent } from '../../agent-client/wait-for-agent';
import { createOwnedFile } from '../../files/write-regular-file';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import { waitForGuestAge } from '../../sleep/wait-for-guest-age';
import { GROUP_RUN_FILE } from '../../storage/vm-paths';
import type { ImpCgroup } from './cpu-cgroups';
import { createGroupIndex } from './create-group-index';
import type { GroupIndex } from './create-group-index';
import { createGroupLaunch } from './create-group-launch';
import { setupTemplateFile } from './create-jails';
import type { JailUser, Jails, RunPaths } from './create-jails';
import type { UffdWatch } from './create-uffd-watch';
import { createVsockDial } from './create-vsock-dial';
import type { CreateFirecrackerClient, HugePages } from './firecracker-client';
import { setupVm } from './setup-vm';
import {
  buildFirecrackerCommand,
  readLogTail,
  startFirecracker,
  waitForExit,
} from './start-firecracker';
import type { SpawnVm } from './types';

export interface TemplateBuildPlan {
  readonly vmId: string;
  readonly firecrackerBin: string;
  readonly kernelPath: string;
  readonly systemDrivePath: string;
  readonly bootArgs: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly hugePages: HugePages;
  readonly workDir: string;
  readonly paths: RunPaths;
  readonly placeholderPath: string;
  readonly tap: string;

  // the namespace that holds the tap; none when the tap is on the host
  readonly netns?: string | null;
  readonly guestMac: string;
  readonly jailId: string;
  readonly jail: JailUser | null;
  readonly cgroup: ImpCgroup | null;

  // on a host kernel before 6.7, a guest snapshotted too young restores slowly
  readonly minGuestUptimeMs: number;
  readonly snapshotDir: string;
  readonly vmstate: string;
  readonly memFile: string;
}

export interface TemplateVmOptions {
  readonly spawn: SpawnVm;
  readonly mergeWrapper?: string | null;
  readonly createClient: CreateFirecrackerClient;
  readonly uffdHandlerBin?: string | null;
  readonly uffdWatch?: UffdWatch;
  readonly groups?: GroupIndex;
  readonly procRoot?: string;
  readonly clock: Pick<Clock, 'now'>;
}

export async function createTemplateVm(
  plan: Readonly<TemplateBuildPlan>,
  jails: Jails,
  options: Readonly<TemplateVmOptions>,
): Promise<void> {
  try {
    await runBuildVm(plan, jails, options);

    setupTemplateFile(plan.vmstate);
    setupTemplateFile(plan.memFile);
    writeToDisk([plan.vmstate, plan.memFile, plan.snapshotDir]);
  } catch (error) {
    if (error instanceof VmSurvivedError) {
      throw error;
    }

    rmSync(plan.snapshotDir, { recursive: true, force: true });

    throw new Error(
      `template build failed: ${getErrorMessage(error)}\n${readLogTail(plan.paths.logFile)}`,
      { cause: error },
    );
  }
}

async function runBuildVm(
  plan: Readonly<TemplateBuildPlan>,
  jails: Jails,
  options: Readonly<TemplateVmOptions>,
): Promise<void> {
  // the build's jail ID stands for the imp ID, and its work directory holds the temporary file
  const groups = options.groups ?? createGroupIndex(null);

  const group = createGroupLaunch(groups, buildGroupPaths(plan), {
    vmId: plan.vmId,
    jailUid: plan.jail?.uid ?? null,
    isJailed: plan.jail !== null,
  });

  let survived = false;

  try {
    const argv =
      plan.jail === null
        ? buildFirecrackerCommand(plan.firecrackerBin, plan.paths.apiSocket)
        : await jails.prepareBuild({
            id: plan.jailId,
            user: plan.jail,
            workDir: plan.workDir,
            paths: plan.paths,
            readOnlyFiles: [plan.kernelPath, plan.systemDrivePath],
            scratchFiles: [{ path: plan.placeholderPath, sizeFrom: plan.placeholderPath }],
            netns: plan.netns ?? null,
          });

    const pid = await startFirecracker(argv, plan.paths, plan.cgroup?.procsPath ?? null, {
      mergeWrapper: options.mergeWrapper ?? null,
      netnsPath: pickNetnsPath(plan),
      group,
      spawn: options.spawn,
      clock: options.clock,
    });

    try {
      const api = options.createClient(plan.paths.apiSocket);

      await setupVm(api, {
        kernelPath: plan.kernelPath,
        bootArgs: plan.bootArgs,
        vcpus: plan.vcpus,
        memoryMib: plan.memoryMib,
        hugePages: plan.hugePages,
        diskPath: plan.placeholderPath,
        systemDrivePath: plan.systemDrivePath,
        vsockPath: plan.paths.vsockSocket,
        tap: plan.tap,
        guestMac: plan.guestMac,
      });

      jails.removeUffdDevice(plan.jailId);
      jails.seal(plan.paths, pid);

      await api.instanceStart();

      await waitForAgent(createVsockDial(plan.paths), {
        deadlineMs: VM_DEADLINES.agentMs,
        isParked: true,
      });

      await waitForGuestAge({
        readUptimeMs: async () => {
          const ping = await sendPing(createVsockDial(plan.paths));

          return ping.uptimeMs ?? null;
        },
        minUptimeMs: plan.minGuestUptimeMs,
        isWanted: () => Promise.resolve(true),
      });

      await api.pause();

      const owner = plan.jail ?? IMPD_USER;

      mkdirSync(plan.snapshotDir, { recursive: true });
      createOwnedFile(plan.vmstate, owner);
      createOwnedFile(plan.memFile, owner);

      // a Full snapshot of a 2 MiB guest takes a pool page for each block it
      // never touched, and a Diff into the empty file writes only the rest
      const snapshotType = plan.hugePages === '2M' ? 'Diff' : 'Full';

      await api.createSnapshot(
        { snapshotPath: plan.vmstate, memFilePath: plan.memFile },
        snapshotType,
      );
    } finally {
      await stopTemplateProcess(plan, pid, groups, options.procRoot ?? '/proc');
    }
  } catch (error) {
    survived = error instanceof VmSurvivedError;
    throw error;
  } finally {
    if (!survived) {
      group.remove();
    }

    if (plan.jail !== null && !survived) {
      await jails.release(plan.jailId);
    }
  }
}

function buildGroupPaths(plan: Readonly<TemplateBuildPlan>) {
  return {
    impId: plan.jailId,
    apiSocket: plan.paths.apiSocket,
    groupFile: join(plan.paths.runDir, GROUP_RUN_FILE),
    groupTempFile: join(plan.workDir, `${GROUP_RUN_FILE}.new`),
  };
}

// the jailer joins its own namespace, so only a VM without it needs the path
function pickNetnsPath(plan: Readonly<Pick<TemplateBuildPlan, 'jail' | 'netns'>>): string | null {
  return plan.netns === undefined || plan.netns === null || plan.jail !== null
    ? null
    : buildNetnsPath(plan.netns);
}

async function stopTemplateProcess(
  plan: TemplateBuildPlan,
  pid: number,
  groups: GroupIndex,
  procRoot: string,
): Promise<void> {
  try {
    const recorded = groups.read(plan.vmId)?.vmm;

    if (recorded?.pid !== pid) {
      throw new Error('the build’s process identity was not recorded');
    }

    const startTicks = recorded.startTicks;

    if (readStartTicks(pid, procRoot, true) !== startTicks) {
      return;
    }

    stopPid(pid);

    const exited = await waitForExit(pid, plan.paths.apiSocket, VM_DEADLINES.killMs, {
      procRoot,
      startTicks,
    });

    if (exited) {
      return;
    }
  } catch (error) {
    throw new VmSurvivedError(
      pid,
      `cannot prove template VM exit: ${getErrorMessage(error)}`,
      plan.vmId,
    );
  }

  throw new VmSurvivedError(pid, undefined, plan.vmId);
}

// A load or resume failure is the template's own, and so is a parked agent that
// never answers, unless the host was too busy for it: the template store tells
// those apart. A failure after the claim is the imp's.
export type TemplateFault = 'load' | 'agent' | null;
