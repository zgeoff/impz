import { stopPid } from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { sendShutdown } from '../../agent-client/send-agent-request';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { createVsockDial } from './create-vsock-dial';
import { readGroupRecord } from './group-record';
import { probeProcessAlive, waitForExit } from './start-firecracker';
import { stopUffdHandler } from './start-uffd-handler';

const SHUTDOWN_TIMEOUT_MS = 10_000;

interface VmStopperDeps {
  readonly procRoot: string;
  readonly removeVmMounts: (
    paths: ImpVmPaths,
    stoppedPid?: number,
    isRecordKept?: boolean,
  ) => Promise<void>;
}

interface VmStopper {
  readonly stopVmNow: (pid: number, paths: ImpVmPaths, isRecordKept?: boolean) => Promise<boolean>;

  // The page handler belongs to the VM that the group record names, and a stray shares its path,
  // so only the stop of the record's VM stops the handler, and it stops whether or not the VM died.
  readonly stopVm: (
    pid: number,
    paths: ImpVmPaths,
    graceful: boolean,
    isStray?: boolean,
  ) => Promise<void>;
}

export function createVmStopper(deps: Readonly<VmStopperDeps>): VmStopper {
  const procRoot = deps.procRoot;
  const removeVmMounts = deps.removeVmMounts;

  const stopVmNow: VmStopper['stopVmNow'] = async (pid, paths, isRecordKept = false) => {
    stopPid(pid);

    const exited = await waitForExit(pid, paths.apiSocket, VM_DEADLINES.killMs, { procRoot });

    if (exited) {
      await removeVmMounts(paths, pid, isRecordKept);
    }

    return exited;
  };

  const stopVmProcess = async (
    pid: number,
    paths: ImpVmPaths,
    graceful: boolean,
  ): Promise<void> => {
    if (!probeProcessAlive(pid, paths.apiSocket, procRoot)) {
      await removeVmMounts(paths, pid, true);

      return;
    }

    if (graceful) {
      try {
        await sendShutdown(createVsockDial(paths));

        const exited = await waitForExit(pid, paths.apiSocket, SHUTDOWN_TIMEOUT_MS, { procRoot });

        if (exited) {
          await removeVmMounts(paths, pid, true);

          return;
        }
      } catch {
        // the agent is gone or hung; kill below
      }
    }

    const killed = await stopVmNow(pid, paths, true);

    if (!killed) {
      throw new VmSurvivedError(pid);
    }
  };

  const stopVm: VmStopper['stopVm'] = async (pid, paths, graceful, isStray = false) => {
    const failures: unknown[] = [];

    await stopVmProcess(pid, paths, graceful).catch((error: unknown) => {
      failures.push(error);
    });

    // the handler stops whether or not the VM died, and the record that names it stays while it lives
    if (!isStray) {
      await stopUffdHandler(paths, procRoot, readGroupRecord(paths)?.pageHandler).catch(
        (error: unknown) => {
          failures.push(error);
        },
      );
    }

    if (failures.length > 0) {
      throw failures[0];
    }
  };

  return { stopVmNow, stopVm };
}
