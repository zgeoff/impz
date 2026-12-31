import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import {
  readStartTicks,
  readStatFields,
  stopPid,
} from '../../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { waitForVmIdentity } from '../../../platform/process/wait-for-vm-identity';
import { sendShutdown } from '../../agent-client/send-agent-request';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { createVsockDial } from './create-vsock-dial';
import { readGroupRecord } from './group-record';
import { readLaunchStartTicks } from './read-launch-start-ticks';
import { isImpVm, probeProcessAlive, readVmOwner } from './start-firecracker';
import { stopUffdHandler } from './start-uffd-handler';

const SHUTDOWN_TIMEOUT_MS = 10_000;

type Child = Pick<Bun.Subprocess, 'pid' | 'signalCode' | 'exitCode'>;

interface VmStopperDeps {
  readonly procRoot: string;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly removeVmMounts: (
    paths: ImpVmPaths,
    stoppedPid?: number,
    isRecordKept?: boolean,
  ) => Promise<void>;
}

interface VmStopper {
  readonly trackChild: (vmID: string, child: Child) => void;
  readonly forgetChild: (vmID: string, child: Child) => void;
  readonly stopVmNow: (
    pid: number,
    paths: ImpVmPaths,
    isRecordKept?: boolean,
  ) => Promise<'stopped' | 'gone' | 'survived'>;

  // The page handler belongs to the VM that the group record names, and a stray shares its path,
  // so only the stop of the record's VM stops the handler, and it stops whether or not the VM died.
  readonly stopVm: (
    pid: number,
    paths: ImpVmPaths,
    graceful: boolean,
    isStray?: boolean,
  ) => Promise<void | 'gone'>;
}

export function createVmStopper(deps: Readonly<VmStopperDeps>): VmStopper {
  const procRoot = deps.procRoot;

  const children = new Map<string, { readonly child: Child; readonly startTicks: number | null }>();

  const removeVmMounts = deps.removeVmMounts;

  const waitForExit = async (
    pid: number,
    timeoutMs: number,
    startTicks: number | undefined,
    child?: Child,
  ) => {
    const deadline = deps.clock.now() + timeoutMs;

    for (;;) {
      const exit = readExit(pid, procRoot, startTicks);

      if (exit !== null) {
        if (child === undefined) {
          return exit;
        }

        if (child.signalCode !== null || child.exitCode !== null) {
          return { killed: child.signalCode === 'SIGKILL' };
        }
      }

      if (deps.clock.now() >= deadline) {
        return exit;
      }

      await deps.clock.sleep(10);
    }
  };

  const stopVmNow: VmStopper['stopVmNow'] = async (pid, paths, isRecordKept = false) => {
    const record = readGroupRecord(paths);
    const recorded = record?.vmm;
    const tracked = record && children.get(record.vmId);
    const before = readStatFields(pid, procRoot);

    const startTicks =
      recorded?.pid === pid && recorded.startTicks === Number(before?.[19])
        ? recorded.startTicks
        : undefined;

    const matching =
      tracked?.child.pid === pid && tracked.startTicks === startTicks ? tracked.child : undefined;

    // Linux can accept a signal after a process has begun exiting. Field 9 contains PF_EXITING.
    const flags = Number(before?.[6]);
    const exiting = before?.[0] === 'Z' || before?.[0] === 'X' || (flags & 4) !== 0;

    if (recorded?.pid === pid && before !== null && startTicks === undefined) {
      throw new VmSurvivedError(pid, 'the PID now belongs to a different process');
    }

    const signalled = before !== null && !exiting && stopPid(pid);

    const exit = await waitForExit(pid, VM_DEADLINES.killMs, startTicks, matching);

    if (exit === null) {
      return 'survived';
    }

    await removeVmMounts(paths, pid, isRecordKept);

    return signalled && exit.killed ? 'stopped' : 'gone';
  };

  const stopVmProcess = async (
    pid: number,
    paths: ImpVmPaths,
    graceful: boolean,
  ): Promise<void | 'gone'> => {
    if (!probeProcessAlive(pid, paths.apiSocket, procRoot)) {
      const record = readGroupRecord(paths);
      const vmm = record?.vmm;
      let alive = false;

      if (record !== null && vmm?.pid === pid) {
        const failure = new VmSurvivedError(pid, 'cannot verify VM ownership', record.vmId);

        const identified = await waitForVmIdentity(() => {
          const current = readGroupRecord(paths);

          if (
            current?.vmId !== record.vmId ||
            current.vmm?.pid !== pid ||
            current.vmm.startTicks !== vmm.startTicks
          ) {
            throw failure;
          }

          if (readLaunchStartTicks(pid, procRoot, record.vmId) !== vmm.startTicks) {
            if (probeProcessAlive(pid, paths.apiSocket, procRoot)) {
              throw failure;
            }

            return false;
          }

          if (!probeProcessAlive(pid, paths.apiSocket, procRoot)) {
            return null;
          }

          if (!isImpVm(readVmOwner(pid, procRoot), record.impId, record.jailUid)) {
            throw failure;
          }

          return true;
        }, deps.clock);

        if (identified === null) {
          throw failure;
        }

        alive = identified;
      }

      if (!alive) {
        await removeVmMounts(paths, pid, true);

        return 'gone';
      }
    }

    if (graceful) {
      const recorded = readGroupRecord(paths)?.vmm;

      if (recorded?.pid === pid && recorded.startTicks !== readStartTicks(pid, procRoot)) {
        throw new VmSurvivedError(pid, 'the PID now belongs to a different process');
      }

      try {
        await sendShutdown(createVsockDial(paths));

        const exited = await waitForExit(pid, SHUTDOWN_TIMEOUT_MS, undefined);

        if (exited !== null) {
          await removeVmMounts(paths, pid, true);

          return 'gone';
        }
      } catch {
        // the agent is gone or hung; kill below
      }
    }

    const killed = await stopVmNow(pid, paths, true);

    return match(killed)
      .with('survived', () => {
        throw new VmSurvivedError(pid);
      })
      .with('gone', () => 'gone' as const)
      .with('stopped', () => {})
      .exhaustive();
  };

  const stopVm: VmStopper['stopVm'] = async (pid, paths, graceful, isStray = false) => {
    const failures: unknown[] = [];

    const outcome = await stopVmProcess(pid, paths, graceful).catch((error: unknown) => {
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
      throw failures.find((failure) => failure instanceof VmSurvivedError) ?? failures[0];
    }

    return outcome;
  };

  return {
    stopVmNow,
    stopVm,
    trackChild: (vmID, child) => {
      if (child.signalCode === null && child.exitCode === null) {
        children.set(vmID, { child, startTicks: readStartTicks(child.pid, procRoot) });
      }
    },
    forgetChild: (vmID, child) => {
      if (children.get(vmID)?.child === child) {
        children.delete(vmID);
      }
    },
  };
}

function readExit(
  pid: number,
  procRoot: string,
  startTicks: number | undefined,
): { killed: boolean } | null {
  const fields = readStatFields(pid, procRoot);

  if (fields?.[0] === 'Z' || fields?.[0] === 'X') {
    // Field 52 contains wait status. A reaped process leaves no status for an adopting daemon.
    return { killed: Number(fields[19]) === startTicks && Number(fields[49]) === 9 };
  }

  try {
    process.kill(pid, 0);

    return null;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
      ? { killed: false }
      : null;
  }
}
