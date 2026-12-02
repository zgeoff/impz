import { existsSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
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
import type { WakeOutcome, WakeRequest } from './types';
import { UnusableMemoryError } from './unusable-memory-error';
import type { RunningVm, VmPlacement, VmRuntime } from './vm-runtime';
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

export function makeWakeVm(deps: Readonly<WakeDeps>): VmRuntime['wakeVm'] {
  return (request) => {
    const start = pickWakeStart(readUnusableMemory(deps, request));

    return match(start)
      .with({ kind: 'give-up' }, (giveUp) =>
        runFallback(deps, request, giveUp.reason, { isResumeStarted: false }),
      )
      .with({ kind: 'admit' }, () => runAdmittedWake(deps, request))
      .exhaustive();
  };
}

// where a wake starts: with the memory given up on, or with a request for the RAM to restore it
type WakeStart =
  | { readonly kind: 'give-up'; readonly reason: UnusableMemory }
  | { readonly kind: 'admit' };

function pickWakeStart(unusable: UnusableMemory | null): WakeStart {
  return unusable === null ? { kind: 'admit' } : { kind: 'give-up', reason: unusable };
}

function readUnusableMemory(deps: Readonly<WakeDeps>, request: WakeRequest): UnusableMemory | null {
  if (request.memory === undefined) {
    return { code: 'none' };
  }

  return deps.backend.findIncompatibility(request.memory, deps.backend.readHostIdentity());
}

// whether the load reached resume, after which the guest may have written its disk
interface WakeProgress {
  isResumeStarted: boolean;
}

// What the sleep memory becomes once its restore is given up. Memory that no guest resumed from
// stays on disk, and the caller decides when its record goes. Memory that a guest resumed from goes,
// for that guest may have written the disk.
async function runFallback(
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
    isMemoryKept: probeMemoryKept(paths, progress),
  };

  if (request.onUnusableMemory === 'fail') {
    throw new UnusableMemoryError(fallback);
  }

  const vm = await request.bootFresh(fallback);

  // the fresh boot may have taken the memory, so the outcome reads the disk again
  return {
    kind: 'booted',
    vm,
    fallback: { ...fallback, isMemoryKept: probeMemoryKept(paths, progress) },
  };
}

function probeMemoryKept(paths: ImpPaths, progress: Readonly<WakeProgress>): boolean {
  return !progress.isResumeStarted && existsSync(paths.memFile);
}

async function runAdmittedWake(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
): Promise<WakeOutcome> {
  const admission = await request.admit();

  return match(admission)
    .with({ kind: 'no-room' }, (refusal) =>
      runFallback(
        deps,
        request,
        { code: 'no-room', detail: refusal.detail },
        { isResumeStarted: false },
      ),
    )
    .with({ kind: 'admitted' }, () => runRestoreOrFallback(deps, request))
    .exhaustive();
}

async function runRestoreOrFallback(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
): Promise<WakeOutcome> {
  const progress: WakeProgress = { isResumeStarted: false };

  try {
    return { kind: 'restored', vm: await runRestore(deps, request, progress) };
  } catch (error) {
    // a VM that will not die may hold the disk, so no fresh guest boots beside it, and the error
    // that names it reaches the caller whatever wraps it
    const survivor = findSurvivor(error);

    if (survivor !== null) {
      throw survivor;
    }

    // a wake without a cgroup is refused as it was asked, and boots nothing fresh
    if (error instanceof NoJailCgroupError) {
      throw error;
    }

    return runFallback(deps, request, buildLoadFailure(error, request.probeOomKill()), progress);
  }
}

// the agent of a woken guest that is not the one of the sleep memory
class WrongGuestError extends Error {
  override name = 'WrongGuestError';
}

async function runRestore(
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
      const failed = await runFailWake(deps, handle, error, cgroup);

      throw keepSurvivor(error, failed);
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
    const failed = await runFailWake(deps, handle, error, cgroup);

    if (!(error instanceof WrongGuestError)) {
      throw keepSurvivor(error, failed);
    }

    if (isCleanFailure(failed, error)) {
      throw error;
    }

    // a wrong guest that will not stop may hold the disk, so its failure is no fallback
    throw failed instanceof VmSurvivedError
      ? failed
      : new VmSurvivedError(deps.findGroup(handle)?.pid ?? 0, getErrorMessage(failed), handle.vmId);
  }
}

// A cleanup that rejects never proved the group stopped, so the wake fails as a survivor and boots
// nothing fresh beside it.
async function runFailWake(
  deps: Readonly<WakeDeps>,
  handle: VmHandle,
  error: unknown,
  cgroup: ImpCgroup | null,
): Promise<unknown> {
  try {
    const failed = await deps.failWake(handle, error, cgroup);

    // a clean-up that ends its own way, with the wake's error as no cause, is a stop that failed
    // and left the group's record, so the group is not proved gone
    if (isCleanFailure(failed, error) || findSurvivor(failed) !== null) {
      return failed;
    }

    return new VmSurvivedError(
      deps.findGroup(handle)?.pid ?? 0,
      getErrorMessage(failed),
      handle.vmId,
    );
  } catch (error_) {
    return new VmSurvivedError(
      deps.findGroup(handle)?.pid ?? 0,
      `wake failed: ${getErrorMessage(error)}; its clean-up failed: ${getErrorMessage(error_)}`,
      handle.vmId,
    );
  }
}

function isCleanFailure(failed: unknown, error: unknown): boolean {
  return failed instanceof Error && failed.cause === error;
}

// the survivor that a failure names, through any chain of causes
function findSurvivor(error: unknown): VmSurvivedError | null {
  const seen = new Set<unknown>();

  for (let link = error; link instanceof Error && !seen.has(link); link = link.cause) {
    if (link instanceof VmSurvivedError) {
      return link;
    }

    seen.add(link);
  }

  return null;
}

// a failure that already names a survivor keeps it, however the cleanup after it ended
function keepSurvivor(error: unknown, failed: unknown): unknown {
  return findSurvivor(error) ?? failed;
}

function buildLoadFailure(error: unknown, isOomKill: boolean): UnusableMemory {
  if (error instanceof WrongGuestError) {
    return { code: 'wrong-guest', detail: error.message };
  }

  const failure = error instanceof Error ? error : new Error(getErrorMessage(error));

  return { code: 'load-failed', detail: failure.message.split('\n')[0] ?? '', isOomKill };
}
