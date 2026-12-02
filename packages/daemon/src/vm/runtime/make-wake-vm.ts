import { existsSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { JailUser } from '../backends/firecracker/create-jails';
import { createMarks } from '../backends/firecracker/setup-vm';
import type { VmBackend } from '../backends/vm-backend';
import type { Fallback, UnusableMemory } from '../imps-contract/types';
import { buildFirecrackerHandle, buildVmId } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { removeSnapshot } from '../sleep/snapshot-meta';
import type { ImpPaths } from '../storage/build-imp-paths';
import type { Group } from './create-group-finder';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import type { WakeOutcome } from './types';
import { UnusableMemoryError } from './unusable-memory-error';
import type { RunningVm, VmPlacement, VmRuntime, WakeRequest } from './vm-runtime';
import type { VmSteps } from './vm-steps';

interface WakeDeps {
  readonly steps: VmSteps;
  readonly backend: VmBackend;
  readonly firecrackerBin: string;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly findJail: (placement: VmPlacement) => JailUser | null;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly takeCgroup: (placement: VmPlacement) => ImpCgroup | null;

  // stops what a failed wake left and returns the error that the wake fails with
  readonly failWake: (
    handle: VmHandle,
    error: unknown,
    cgroup: ImpCgroup | null,
  ) => Promise<unknown>;
}

// the agent of a woken guest that is not the one of the sleep memory
class WrongGuestError extends Error {
  override name = 'WrongGuestError';
}

// whether the load reached resume, after which the guest may have written its disk
interface WakeProgress {
  isResumeStarted: boolean;
}

export function makeWakeVm(deps: Readonly<WakeDeps>): VmRuntime['wakeVm'] {
  return async (request) => {
    const unusable =
      request.memory === undefined ? { code: 'none' as const } : readUnusable(deps, request.memory);

    if (unusable !== null) {
      return settleWake(deps, request, unusable, { isResumeStarted: false });
    }

    const admission = await request.admit();

    if (admission.kind === 'no-room') {
      return settleWake(
        deps,
        request,
        { code: 'no-room', detail: admission.detail },
        { isResumeStarted: false },
      );
    }

    const progress: WakeProgress = { isResumeStarted: false };

    try {
      return { kind: 'restored', vm: await restoreMemory(deps, request, progress) };
    } catch (error) {
      // a VM that will not die may hold the disk, and a wake without a cgroup is refused as it was
      // asked: neither boots fresh
      if (error instanceof NoJailCgroupError || error instanceof VmSurvivedError) {
        throw error;
      }

      return settleWake(deps, request, buildLoadFailure(error, request.isOomKill()), progress);
    }
  };
}

function readUnusable(
  deps: Readonly<WakeDeps>,
  memory: NonNullable<WakeRequest['memory']>,
): UnusableMemory | null {
  return deps.backend.findIncompatibility(memory, deps.backend.readHostIdentity());
}

// What the sleep memory becomes once its restore is given up. Memory that no guest resumed from
// stays on disk, and the caller decides when its record goes. Memory that a guest resumed from goes,
// for that guest may have written the disk.
async function settleWake(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
  reason: UnusableMemory,
  progress: Readonly<WakeProgress>,
): Promise<WakeOutcome> {
  const paths = deps.findPaths(request.impId);

  if (request.memory === undefined || progress.isResumeStarted) {
    removeSnapshot(paths);
  }

  const fallback: Fallback = {
    reason,
    atMs: Date.now(),
    isMemoryKept: !progress.isResumeStarted && existsSync(paths.memFile),
  };

  if (request.onUnusableMemory === 'fail') {
    throw new UnusableMemoryError(fallback);
  }

  return { kind: 'booted', vm: await request.boot(fallback), fallback };
}

async function restoreMemory(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
  progress: WakeProgress,
): Promise<RunningVm> {
  const timer = createMarks();
  const handle = buildFirecrackerHandle(buildVmId());
  const isUffd = request.hugePages === '2M';

  await request.connect();

  const cgroup = deps.takeCgroup(request);

  cgroup?.liftLimit();

  try {
    const launched = await deps.steps.launch({
      vmId: handle.vmId,
      impId: request.impId,
      firecrackerBin: deps.firecrackerBin,
      cgroup,
      jail: deps.findJail(request),
      readOnlyFiles: request.readOnlyFiles,
      hasPageHandler: isUffd,
      purpose: 'wake',
    });

    timer.addMarks(launched);
  } catch (error) {
    // a launch that spawned and then failed, such as a page handler that did not start, left
    // processes that the failure cleans up, whether or not Firecracker still runs; one that never
    // spawned left nothing
    const group = deps.findGroup(handle);

    if (group !== null && group.pid !== null) {
      throw await deps.failWake(handle, error, cgroup);
    }

    cgroup?.applyLimit();
    throw error;
  }

  try {
    const load = request.hugePages === undefined ? {} : { hugePages: request.hugePages };

    await deps.steps.loadMemory(handle, load);

    progress.isResumeStarted = true;

    await deps.steps.resume(handle);

    cgroup?.applyLimit();
    timer.setMark('load');

    const guest = await deps.steps.waitForGuest(handle, { kind: 'wake', hasPageHandler: isUffd });

    timer.addMarks(guest.timings);

    // The memory reopens the drive the VM booted from, so its agent answers with the version it
    // had then, and any other version is another guest.
    if (
      request.expectedAgentVersion !== undefined &&
      guest.agentVersion !== request.expectedAgentVersion
    ) {
      throw new WrongGuestError(
        `the agent answered as ${guest.agentVersion}, not ${request.expectedAgentVersion}`,
      );
    }

    return {
      handle,
      hugePages: request.hugePages ?? 'None',
      firecrackerVersion: guest.firecrackerVersion,
      agentVersion: guest.agentVersion,
      timings: timer.marks,
      bootId: guest.bootId,
      ...(guest.pageHandler !== undefined && { pageHandler: guest.pageHandler }),
    };
  } catch (error) {
    const failed = await deps.failWake(handle, error, cgroup);

    if (!(error instanceof WrongGuestError)) {
      throw failed;
    }

    if (failed instanceof Error && failed.cause === error) {
      throw error;
    }

    // a wrong guest that will not stop may hold the disk, so its failure is no fallback
    throw failed instanceof VmSurvivedError
      ? failed
      : new VmSurvivedError(deps.findGroup(handle)?.pid ?? 0, getErrorMessage(failed), handle.vmId);
  }
}

function buildLoadFailure(error: unknown, isOomKill: boolean): UnusableMemory {
  if (error instanceof WrongGuestError) {
    return { code: 'wrong-guest', detail: error.message };
  }

  const failure = error instanceof Error ? error : new Error(getErrorMessage(error));

  return { code: 'load-failed', detail: failure.message.split('\n')[0] ?? '', isOomKill };
}
