import type { Operation, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import * as z from 'zod';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { hasFeature } from '../../../vm/agent-client/build-agent-outdated-error';
import type { Fallback, UnusableMemory } from '../../../vm/imps-contract/types';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import { findSurvivor } from '../../../vm/runtime/find-survivor';
import { NoJailCgroupError } from '../../../vm/runtime/no-jail-cgroup-error';
import type { RunningVm, VmRuntime } from '../../../vm/runtime/vm-runtime';
import { WakeResultSchema } from '../../../vm/runtime/wake-params';
import type { WakeParams } from '../../../vm/runtime/wake-params';
import { WrongGuestError } from '../../../vm/runtime/wrong-guest-error';
import { LeaseLostError } from '../leases/lease-lost-error';
import { requireLeasePlacement } from '../leases/require-lease-placement';
import { createWakeVMs } from '../vms/create-wake-vms';
import type { LaunchCalls, VMsDependencies, WakeVMs } from '../vms/types';
import { createWakeOperation } from './create-wake-operation';
import { pickClaimRefusal } from './pick-claim-refusal';
import type {
  LoadCalls,
  MemoryLoads,
  WakeOperation,
  WakeOperationDeps,
  WakeOutcome,
  WakeRequest,
} from './types';
import { UnusableMemoryError } from './unusable-memory-error';

type MemoryHost = Pick<VmRuntime, 'findIncompatibility' | 'readHostIdentity'>;

interface MemoryLoadsDependencies extends Omit<
  WakeOperationDeps,
  'awaitDisk' | 'findCalls' | 'findVMs' | 'isDiskPending'
> {
  // the VM runtime, which is built after the loads
  readonly findRuntime: () => MemoryHost & ReturnType<VMsDependencies<'wakes'>['findRuntime']>;
  readonly findCalls: () => LoadCalls & LaunchCalls;

  // the operation runner, which is built after the loads
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface LoadContext extends Pick<
  MemoryLoadsDependencies,
  'findCalls' | 'findRunner' | 'now' | 'readOperation'
> {
  readonly operation: WakeOperation;
  readonly findVMs: () => WakeVMs;

  // The size of each imp's disk, still being made, that a template restore's claim step waits for,
  // by imp ID. None is pending after a restart, which fails a restore that it cut.
  readonly pendingDisks: Map<string, Promise<number>>;
}

export function createMemoryLoads(deps: Readonly<MemoryLoadsDependencies>): MemoryLoads {
  const pendingDisks: LoadContext['pendingDisks'] = new Map();

  const findVMs = createWakeVMs(deps);

  const operation = createWakeOperation({
    ...deps,
    findVMs,
    awaitDisk: (impId) =>
      pendingDisks.get(impId) ??
      Promise.reject(new Error(`no disk of imp ${impId} is pending for its restore`)),
    isDiskPending: (impId) => pendingDisks.has(impId),
  });

  const context = { ...deps, findVMs, operation, pendingDisks };

  return {
    definitions: [operation.definition, operation.claimDefinition, operation.templateDefinition],
    wakeVM: async (request) => {
      const unusable = readUnusableMemory(deps.findRuntime(), request);

      const outcome =
        unusable === null
          ? await runAdmittedWake(context, request)
          : await runFallback(context, request, unusable, { isResumeStarted: false });

      return outcome;
    },
    readRefusal: (request) => readUnusableMemory(deps.findRuntime(), request),
  };
}

function readUnusableMemory(vms: MemoryHost, request: WakeRequest): UnusableMemory | null {
  // a boot template's key hashes the guest kernel, system drive, Firecracker and snapshot versions,
  // the host kernel and the CPU, so its restore checks no memory identity and no agent version
  if (request.claim?.kind === 'template') {
    return null;
  }

  if (request.memory === undefined) {
    return { code: 'none' };
  }

  const incompatible = vms.findIncompatibility(request.memory, vms.readHostIdentity());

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

function runAdmittedWake(context: LoadContext, request: WakeRequest): Promise<WakeOutcome> {
  const admission = request.admission ?? { kind: 'admitted' };

  return match(admission)
    .with({ kind: 'no-room' }, (refusal) =>
      runFallback(
        context,
        request,
        { code: 'no-room', detail: refusal.detail },
        { isResumeStarted: false },
      ),
    )
    .with({ kind: 'admitted' }, () => runRestoreOrFallback(context, request))
    .exhaustive();
}

// whether the load reached resume, after which the guest may have written its disk
interface WakeProgress {
  vmID?: string;
  isResumeStarted: boolean;

  // the step that failed, which a restore of a boot template maps to the template's fault
  failedStep?: string | null;
}

// Memory that no guest resumed from keeps its tag, and the wake's hold on it goes here. Memory that
// a guest resumed from has no tag, and its hold goes with the write that ends the wake: until then a
// restart knows by the hold that a guest ran.
async function runFallback(
  context: LoadContext,
  request: WakeRequest,
  reason: UnusableMemory,
  progress: Readonly<WakeProgress>,
): Promise<WakeOutcome> {
  // a boot template's files are shared, and no sleep memory of the imp is spent or kept
  const isTemplate = request.claim?.kind === 'template';
  const isMemoryKept = isTemplate ? false : await probeMemoryKept(context, request.impId, progress);

  if (!isTemplate && (isMemoryKept || request.onUnusableMemory === 'fail')) {
    await context.findCalls().releaseMemory(request.impId);
  }

  const fallback: Fallback = { reason, atMs: context.now(), isMemoryKept };

  if (request.onUnusableMemory === 'fail') {
    throw new UnusableMemoryError(fallback, progress.failedStep ?? null);
  }

  const vm = await request.bootFresh(fallback, progress.vmID);

  // the fresh boot may have taken the memory, so the outcome reads the disk again
  return {
    kind: 'booted',
    vm,
    fallback: {
      ...fallback,
      isMemoryKept: await probeMemoryKept(context, request.impId, progress),
    },
  };
}

function probeMemoryKept(
  context: LoadContext,
  impId: string,
  progress: Readonly<WakeProgress>,
): Promise<boolean> {
  return progress.isResumeStarted
    ? Promise.resolve(false)
    : context.findCalls().probeMemoryKept(impId);
}

async function runRestoreOrFallback(
  context: LoadContext,
  request: WakeRequest,
): Promise<WakeOutcome> {
  const setup = await toSettledResult(request.setUpLease());

  if (setup.status === 'rejected') {
    return runFallback(context, request, buildLoadFailure(setup.reason, false), {
      isResumeStarted: false,
    });
  }

  const lease = setup.value;

  requireLeasePlacement(request, lease);

  const refusal = pickClaimRefusal(request.claim, lease);

  if (refusal !== null) {
    throw new Error(refusal);
  }

  const params = buildWakeParams(request, lease);
  const template = request.template ?? null;

  if (template !== null) {
    context.pendingDisks.set(request.impId, template.diskReady);
  }

  const runForCaller = async (): Promise<WakeOutcome> => {
    const runner = context.findRunner();

    const queued = await runner.start(pickWakeDefinition(context.operation, request.claim), {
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
      await withTemplateCleanup(context, queued.operationId, params, () =>
        runner.run(queued.operationId),
      );

      return await settleWake(context, request, queued.operationId, params);
    } finally {
      context.operation.removeRecords(queued.operationId);
    }
  };

  try {
    return await context.findVMs().runForCaller(params.vmId, template?.replacedVM, runForCaller);
  } finally {
    context.pendingDisks.delete(request.impId);
  }
}

function buildLoadFailure(error: unknown, isOomKill: boolean): UnusableMemory {
  if (error instanceof WrongGuestError) {
    return { code: 'wrong-guest', detail: error.message };
  }

  const failure = error instanceof Error ? error : new Error(getErrorMessage(error));

  return { code: 'load-failed', detail: failure.message.split('\n')[0] ?? '', isOomKill };
}

function buildWakeParams(request: WakeRequest, lease: SlotLease): WakeParams {
  invariant(request.memoryFiles !== undefined, 'a wake that restores has a memory');

  const template = request.template ?? null;

  return {
    vmId: request.vmId,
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

// A throw here ends before the operation's undo, so a template restore's lease and VM go here,
// before a kernel boots on its disk. A VM that will not stop is thrown as the survivor, and a lease
// that will not close is thrown beside the first error, so no caller takes it for closed.
async function withTemplateCleanup<T>(
  context: LoadContext,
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

    const close = await toSettledResult(context.operation.undoClaim({ operationId, params }));
    const stop = await toSettledResult(context.operation.removeVM(operationId, params.vmId));

    if (stop.status === 'rejected') {
      throw stop.reason;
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
  context: LoadContext,
  request: WakeRequest,
  operationId: string,
  params: WakeParams,
): Promise<WakeOutcome> {
  const operation = await withTemplateCleanup(context, operationId, params, async () => {
    const read = await context.readOperation(operationId);

    invariant(read !== null, `the wake operation ${operationId} has no row`);

    return read;
  });

  if (operation.state === 'succeeded') {
    return withTemplateCleanup(context, operationId, params, () =>
      Promise.resolve(readRestored(context, operation, operationId, params)),
    );
  }

  const message = operation.error?.message ?? `the wake ended ${operation.state}`;

  // a VM that will not die may hold the disk, so no fresh guest boots beside it, and the error that
  // names it reaches the caller whatever wraps it: an undo that failed to stop it leaves the
  // operation open
  if (operation.state === 'running') {
    const survivor = context.operation.findSurvivor(operationId);

    if (survivor !== undefined) {
      throw survivor;
    }

    const vm = context.findVMs().findVM(params.vmId);

    // an undo that stopped the VM and then failed leaves the operation open with nothing alive
    const stoppedWith = vm === null ? context.operation.findFailure(operationId) : undefined;

    throw stoppedWith ?? new VmSurvivedError(vm?.pid ?? 0, message, params.vmId);
  }

  const error = context.operation.findFailure(operationId) ?? new Error(message);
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

  const kills = context.findCalls().readOomKills(params.impId);

  // the launch and the load each counted the kills before they began, and the first count is the
  // one that a kill since the wake began shows against
  const counted = operation.steps.flatMap((step) => {
    const record = OomRecordSchema.safeParse(step.undoRecord);

    return record.success ? [record.data.oomKills] : [];
  });

  const isOomKill = kills !== null && counted.length > 0 && kills > Math.min(...counted);
  const failedStep = operation.steps.find((step) => step.state === 'failed')?.name ?? null;

  return runFallback(context, request, buildLoadFailure(error, isOomKill), {
    vmID: params.vmId,
    isResumeStarted,
    failedStep,
  });
}

function readRestored(
  context: LoadContext,
  operation: Operation,
  operationId: string,
  params: WakeParams,
): WakeOutcome {
  const guest = WakeResultSchema.parse(operation.result);
  const run = context.operation.readRun(operationId);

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
