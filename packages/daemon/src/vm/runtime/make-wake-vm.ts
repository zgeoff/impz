import { existsSync } from 'node:fs';
import type { OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { VmBackend } from '../backends/vm-backend';
import type { Fallback, UnusableMemory } from '../imps-contract/types';
import { buildFirecrackerHandle, buildVmId } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { removeSnapshot } from '../sleep/snapshot-meta';
import type { ImpPaths } from '../storage/build-imp-paths';
import type { Group } from './create-group-finder';
import { WrongGuestError } from './create-wake-operation';
import type { WakeOperation } from './create-wake-operation';
import { findSurvivor } from './find-survivor';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import type { WakeDependencies, WakeOutcome, WakeRequest } from './types';
import { UnusableMemoryError } from './unusable-memory-error';
import type { VmOperations } from './vm-operations';
import type { RunningVm, VmRuntime } from './vm-runtime';
import { WakeResultSchema } from './wake-params';
import type { WakeParams } from './wake-params';

interface WakeDeps {
  readonly backend: VmBackend;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly wake: WakeDependencies;
  readonly operation: WakeOperation;
  readonly operations: OperationRunner<ImpTransaction>;
  readonly readOperation: VmOperations['readOperation'];
}

export function makeWakeVm(deps: Readonly<WakeDeps>): VmRuntime['wakeVm'] {
  return async (request) => {
    const spentAt = await deps.wake.readSpentMemoryAt(request.impId);

    const start = pickWakeStart(
      readUnusableMemory(deps, request),
      request.memoryCreatedAt !== undefined && spentAt === request.memoryCreatedAt,
    );

    return match(start)
      .with({ kind: 'give-up' }, (giveUp) =>
        runFallback(deps, request, giveUp.reason, { isResumeStarted: giveUp.isSpent }),
      )
      .with({ kind: 'admit' }, () => runAdmittedWake(deps, request))
      .exhaustive();
  };
}

// where a wake starts: with the memory given up on, or with a request for the RAM to restore it
type WakeStart =
  | { readonly kind: 'give-up'; readonly reason: UnusableMemory; readonly isSpent: boolean }
  | { readonly kind: 'admit' };

// Memory that a guest resumed from never restores again, whatever else is wrong with it.
function pickWakeStart(unusable: UnusableMemory | null, isSpent: boolean): WakeStart {
  if (isSpent) {
    return {
      kind: 'give-up',
      reason: {
        code: 'load-failed',
        detail: 'a guest already resumed from this memory',
        isOomKill: false,
      },
      isSpent: true,
    };
  }

  return unusable === null
    ? { kind: 'admit' }
    : { kind: 'give-up', reason: unusable, isSpent: false };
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
    .with({ kind: 'admitted' }, () => {
      deps.operation.markAdmitted(request.impId);

      return runRestoreOrFallback(deps, request);
    })
    .exhaustive();
}

async function runRestoreOrFallback(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
): Promise<WakeOutcome> {
  invariant(request.memoryCreatedAt !== undefined, 'a wake that restores has a memory');

  const params: WakeParams = {
    vmId: buildVmId(),
    impId: request.impId,
    slot: request.slot,
    cpu: { limit: request.cpu.limit, weight: request.cpu.weight },
    memoryMib: request.memoryMib,
    jailUid: request.jailUid,
    readOnlyFiles: [...request.readOnlyFiles],
    hugePages: request.hugePages ?? null,
    memoryCreatedAt: request.memoryCreatedAt,
    expectedAgentVersion: request.expectedAgentVersion ?? null,
  };

  const queued = await deps.operations.start(deps.operation.definition, {
    params,
    principal: 'impd',
    targetId: request.impId,
    parentId: null,
    retryKey: null,
  });

  try {
    await deps.operations.run(queued.operationId);

    return await settleWake(deps, request, queued.operationId, params);
  } finally {
    deps.operation.removeRecords(queued.operationId);
    deps.operation.forgetAdmitted(request.impId);
  }
}

const OomRecordSchema = z.object({ oomKills: z.number() });

// what the finished operation says: the VM, or the fallback that its failure makes
async function settleWake(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
  operationId: string,
  params: WakeParams,
): Promise<WakeOutcome> {
  const operation = await deps.readOperation(operationId);

  invariant(operation !== null, `the wake operation ${operationId} has no row`);

  if (operation.state === 'succeeded') {
    const guest = WakeResultSchema.parse(operation.result);
    const run = deps.operation.readRun(operationId);

    return {
      kind: 'restored',
      vm: {
        handle: buildFirecrackerHandle(params.vmId),
        hugePages: params.hugePages ?? 'None',
        firecrackerVersion: guest.firecrackerVersion,
        agentVersion: guest.agentVersion,
        timings: run.timings,
        bootId: guest.bootId ?? undefined,
        ...(run.pageHandler !== undefined && { pageHandler: run.pageHandler }),
      } satisfies RunningVm,
    };
  }

  const message = operation.error?.message ?? `the wake ended ${operation.state}`;

  // a VM that will not die may hold the disk, so no fresh guest boots beside it, and the error that
  // names it reaches the caller whatever wraps it: an undo that failed to stop it leaves the
  // operation open
  if (operation.state === 'running') {
    const pid = deps.findGroup(buildFirecrackerHandle(params.vmId))?.pid ?? 0;

    throw (
      deps.operation.findSurvivor(operationId) ?? new VmSurvivedError(pid, message, params.vmId)
    );
  }

  const error = deps.operation.findFailure(operationId) ?? new Error(message);
  const survivor = findSurvivor(error);

  if (survivor !== null) {
    throw survivor;
  }

  // a wake without a cgroup is refused as it was asked, and boots nothing fresh
  if (error instanceof NoJailCgroupError) {
    throw error;
  }

  const resume = operation.steps.find((step) => step.name === 'resume');
  const kills = deps.wake.readOomKills(params.impId);

  // the launch and the load each counted the kills before they began, and the first count is the
  // one that a kill since the wake began shows against
  const counted = operation.steps.flatMap((step) => {
    const record = OomRecordSchema.safeParse(step.undoRecord);

    return record.success ? [record.data.oomKills] : [];
  });

  const isOomKill = kills !== null && counted.length > 0 && kills > Math.min(...counted);

  return runFallback(deps, request, buildLoadFailure(error, isOomKill), {
    isResumeStarted: resume !== undefined && resume.state !== 'queued',
  });
}

function buildLoadFailure(error: unknown, isOomKill: boolean): UnusableMemory {
  if (error instanceof WrongGuestError) {
    return { code: 'wrong-guest', detail: error.message };
  }

  const failure = error instanceof Error ? error : new Error(getErrorMessage(error));

  return { code: 'load-failed', detail: failure.message.split('\n')[0] ?? '', isOomKill };
}
