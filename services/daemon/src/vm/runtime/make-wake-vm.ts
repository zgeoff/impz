import type { Operation, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { hasFeature } from '../agent-client/build-agent-outdated-error';
import type { VmBackend } from '../backends/vm-backend';
import type { Fallback, UnusableMemory } from '../imps-contract/types';
import { buildFirecrackerHandle, buildVmId } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { Group } from './create-group-finder';
import type { createLaunchSteps } from './create-launch-steps';
import type { WakeOperation } from './create-wake-operation';
import { findSurvivor } from './find-survivor';
import { LeaseLostError } from './lease-lost-error';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import { pickClaimRefusal } from './pick-claim-refusal';
import { requireLeasePlacement } from './require-lease-placement';
import type { WakeDependencies, WakeOutcome, WakeRequest } from './types';
import { UnusableMemoryError } from './unusable-memory-error';
import type { VmOperations } from './vm-operations';
import type { RunningVm, VmRuntime } from './vm-runtime';
import { WakeResultSchema } from './wake-params';
import type { WakeParams } from './wake-params';
import { WrongGuestError } from './wrong-guest-error';

interface WakeDeps {
  readonly clock: Pick<Clock, 'now'>;
  readonly backend: VmBackend;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly wake: WakeDependencies;
  readonly operation: WakeOperation;
  readonly operations: OperationRunner<ImpTransaction>;
  readonly readOperation: VmOperations['readOperation'];
  readonly launches: Pick<ReturnType<typeof createLaunchSteps>, 'markLive' | 'forgetLive'>;

  // the size of each imp's disk, still being made, that a template restore's claim step waits for
  readonly pendingDisks: Map<string, Promise<number>>;
}

export function makeWakeVm(deps: Readonly<WakeDeps>): VmRuntime['wakeVm'] {
  return async (request) => {
    const start = pickWakeStart(readUnusableMemory(deps, request));

    const outcome = await match(start)
      .with({ kind: 'give-up' }, (giveUp) =>
        runFallback(deps, request, giveUp.reason, { isResumeStarted: false }),
      )
      .with({ kind: 'admit' }, () => runAdmittedWake(deps, request))
      .exhaustive();

    return outcome;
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
  // a boot template's key hashes the guest kernel, system drive, Firecracker and snapshot versions,
  // the host kernel and the CPU, so its restore checks no memory identity and no agent version
  if (request.claim?.kind === 'template') {
    return null;
  }

  if (request.memory === undefined) {
    return { code: 'none' };
  }

  const incompatible = deps.backend.findIncompatibility(
    request.memory,
    deps.backend.readHostIdentity(),
  );

  if (incompatible !== null) {
    return incompatible;
  }

  // an agent that cannot reidentify would keep the identity in the memory, so the memory is
  // another guest's, and no operation starts for it
  if (request.claim !== null && !hasFeature(request.expectedAgentVersion, 'reidentify')) {
    return {
      code: 'wrong-guest',
      detail: `the agent of the memory is ${request.expectedAgentVersion ?? 'of an unknown version'}, and cannot take a new identity`,
    };
  }

  return null;
}

// whether the load reached resume, after which the guest may have written its disk
interface WakeProgress {
  vmID?: string;
  isResumeStarted: boolean;

  // the step that failed, which a restore of a boot template maps to the template's fault
  failedStep?: string | null;
}

// What the sleep memory becomes once its restore is given up: memory that no guest resumed from
// keeps its tag, and one that a guest resumed from lost it when the resume began, so the wake's
// hold goes and retention takes the memory.
async function runFallback(
  deps: Readonly<WakeDeps>,
  request: WakeRequest,
  reason: UnusableMemory,
  progress: Readonly<WakeProgress>,
): Promise<WakeOutcome> {
  // a boot template's files are shared, and no sleep memory of the imp is spent or kept
  const isTemplate = request.claim?.kind === 'template';

  if (!isTemplate) {
    await deps.wake.releaseMemory(request.impId);
  }

  const isMemoryKept = isTemplate ? false : await probeMemoryKept(deps, request.impId, progress);
  const fallback: Fallback = { reason, atMs: deps.clock.now(), isMemoryKept };

  if (request.onUnusableMemory === 'fail') {
    throw new UnusableMemoryError(fallback, progress.failedStep ?? null);
  }

  const vm = await request.bootFresh(fallback, progress.vmID);

  // the fresh boot may have taken the memory, so the outcome reads the disk again
  return {
    kind: 'booted',
    vm,
    fallback: { ...fallback, isMemoryKept: await probeMemoryKept(deps, request.impId, progress) },
  };
}

function probeMemoryKept(
  deps: Readonly<WakeDeps>,
  impId: string,
  progress: Readonly<WakeProgress>,
): Promise<boolean> {
  return progress.isResumeStarted ? Promise.resolve(false) : deps.wake.probeMemoryKept(impId);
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
  invariant(request.memoryFiles !== undefined, 'a wake that restores has a memory');

  const setup = await setUpLease(request);

  if (setup.kind === 'failed') {
    deps.operation.forgetAdmitted(request.impId);

    return runFallback(deps, request, buildLoadFailure(setup.error, false), {
      isResumeStarted: false,
    });
  }

  const lease = setup.lease;

  requireLeasePlacement(request, lease);

  const refusal = pickClaimRefusal(request.claim, lease);

  if (refusal !== null) {
    deps.operation.forgetAdmitted(request.impId);
    throw new Error(refusal);
  }

  const template = request.template ?? null;

  const params: WakeParams = {
    vmId: buildVmId(),
    impId: request.impId,
    slot: request.slot,
    leaseId: lease.leaseId,
    cpu: { limit: request.cpu.limit, weight: request.cpu.weight },
    memoryMib: request.memoryMib,
    jailUid: request.jailUid,
    readOnlyFiles: [...request.readOnlyFiles],
    hugePages: request.hugePages ?? null,
    memory: request.memoryFiles,
    expectedAgentVersion: request.expectedAgentVersion ?? null,
    claim: request.claim,
    fork: request.fork ?? null,
    isVsockOverridden: request.isVsockOverridden ?? false,
    template: template === null ? null : { placeholderPath: template.placeholderPath },
  };

  // nothing is pending after a restart, which fails a restore that it cut
  if (template !== null) {
    deps.pendingDisks.set(request.impId, template.diskReady);
  }

  deps.launches.markLive(params.vmId, template?.replacedVM);

  try {
    const queued = await deps.operations.start(pickWakeDefinition(deps.operation, request.claim), {
      params,
      principal: 'impd',
      targetId: request.impId,
      parentId: request.parent?.operationId ?? null,
      ...(request.parent !== undefined && {
        parentStep: { name: request.parent.step, record: { vmId: params.vmId } },
      }),
      retryKey: null,
    });

    try {
      await runOperation(deps, queued.operationId, params);

      return await settleWake(deps, request, queued.operationId, params);
    } finally {
      deps.operation.removeRecords(queued.operationId);
      deps.operation.forgetAdmitted(request.impId);
    }
  } finally {
    deps.launches.forgetLive(params.vmId);
    deps.pendingDisks.delete(request.impId);
  }
}

type LeaseSetup =
  | { readonly kind: 'ready'; readonly lease: SlotLease }
  | { readonly kind: 'failed'; readonly error: unknown };

async function setUpLease(request: WakeRequest): Promise<LeaseSetup> {
  try {
    return { kind: 'ready', lease: await request.setUpLease() };
  } catch (error) {
    return { kind: 'failed', error };
  }
}

function buildLoadFailure(error: unknown, isOomKill: boolean): UnusableMemory {
  if (error instanceof WrongGuestError) {
    return { code: 'wrong-guest', detail: error.message };
  }

  const failure = error instanceof Error ? error : new Error(getErrorMessage(error));

  return { code: 'load-failed', detail: failure.message.split('\n')[0] ?? '', isOomKill };
}

function pickWakeDefinition(
  operation: WakeOperation,
  claim: WakeRequest['claim'],
): WakeOperation['definition'] {
  if (claim === null) {
    return operation.definition;
  }

  return match(claim)
    .with({ kind: 'reidentify' }, () => operation.claimDefinition)
    .with({ kind: 'template' }, () => operation.templateDefinition)
    .exhaustive();
}

async function runOperation(
  deps: Readonly<WakeDeps>,
  operationId: string,
  params: WakeParams,
): Promise<void> {
  await withTemplateCleanup(deps, operationId, params, () => deps.operations.run(operationId));
}

// A throw here ends before the operation's undo, so a template restore's lease and VM go here,
// before a kernel boots on its disk. A VM that will not stop is thrown as the survivor, and a lease
// that will not close is thrown beside the first error, so no caller takes it for closed.
async function withTemplateCleanup<T>(
  deps: Readonly<WakeDeps>,
  operationId: string,
  params: WakeParams,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (params.template === null) {
      throw error;
    }

    const close = await toSettledResult(deps.operation.undoClaim({ operationId, params }));

    const stop = await toSettledResult(
      deps.operation.stopGroup(buildFirecrackerHandle(params.vmId), operationId),
    );

    const survivor = stop.status === 'fulfilled' ? null : deps.operation.findSurvivor(operationId);

    if (survivor !== null && survivor !== undefined) {
      throw survivor;
    }

    if (close.status === 'rejected') {
      throw new AggregateError(
        [error, close.reason],
        `${getErrorMessage(error)}; the lease that the claim opened did not close: ${getErrorMessage(close.reason)}`,
        { cause: error },
      );
    }

    throw error;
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
  const operation = await withTemplateCleanup(deps, operationId, params, async () => {
    const read = await deps.readOperation(operationId);

    invariant(read !== null, `the wake operation ${operationId} has no row`);

    return read;
  });

  if (operation.state === 'succeeded') {
    return withTemplateCleanup(deps, operationId, params, () =>
      Promise.resolve(readRestored(deps, operation, operationId, params)),
    );
  }

  const message = operation.error?.message ?? `the wake ended ${operation.state}`;

  // a VM that will not die may hold the disk, so no fresh guest boots beside it, and the error that
  // names it reaches the caller whatever wraps it: an undo that failed to stop it leaves the
  // operation open
  if (operation.state === 'running') {
    const group = deps.findGroup(buildFirecrackerHandle(params.vmId));
    const survivor = deps.operation.findSurvivor(operationId);

    if (survivor !== undefined) {
      throw survivor;
    }

    // an undo that stopped the VM and then failed leaves the operation open with nothing alive
    const stoppedWith = group === null ? deps.operation.findFailure(operationId) : undefined;

    throw stoppedWith ?? new VmSurvivedError(group?.pid ?? 0, message, params.vmId);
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
  const isResumeStarted = resume !== undefined && resume.state !== 'queued';

  // A lease that is gone before the resume says nothing about the memory, which stays asleep with
  // its tag. After it, a guest ran from the memory, which the fallback drops. A boot template's
  // restore boots no kernel on a lost lease, which is the imp's and not the template's.
  const isTemplate = request.claim?.kind === 'template';

  if (error instanceof LeaseLostError && (isTemplate || !isResumeStarted)) {
    throw error;
  }

  const kills = deps.wake.readOomKills(params.impId);

  // the launch and the load each counted the kills before they began, and the first count is the
  // one that a kill since the wake began shows against
  const counted = operation.steps.flatMap((step) => {
    const record = OomRecordSchema.safeParse(step.undoRecord);

    return record.success ? [record.data.oomKills] : [];
  });

  const isOomKill = kills !== null && counted.length > 0 && kills > Math.min(...counted);
  const failedStep = operation.steps.find((step) => step.state === 'failed')?.name ?? null;

  return runFallback(deps, request, buildLoadFailure(error, isOomKill), {
    vmID: params.vmId,
    isResumeStarted,
    failedStep,
  });
}

function readRestored(
  deps: Readonly<WakeDeps>,
  operation: Operation,
  operationId: string,
  params: WakeParams,
): WakeOutcome {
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
      ...(guest.guestSteps !== null && { guestSteps: guest.guestSteps }),
      ...(guest.identityReset !== null && { identityReset: guest.identityReset }),
      ...(run.pageHandler !== undefined && { pageHandler: run.pageHandler }),
    } satisfies RunningVm,
  };
}
