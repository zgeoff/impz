import { defineOperation } from '@impz/durable';
import type { StepDefinition, StepOutput } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import type * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { createMarks } from '../../../platform/process/create-marks';
import { findSurvivor } from '../../../vm/runtime/find-survivor';
import {
  CLAIM_WAKE_KIND,
  SeenGuestSchema,
  TEMPLATE_RESTORE_KIND,
  WAKE_KIND,
  WakeParamsSchema,
} from '../../../vm/runtime/wake-params';
import type { WakeParams } from '../../../vm/runtime/wake-params';
import { WrongGuestError } from '../../../vm/runtime/wrong-guest-error';
import type { PageHandlerStats } from '../../drivers/vm/types';
import type { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import { readStepLease } from '../leases/read-step-lease';
import { admitRecoveredWake } from './admit-recovered-wake';
import { claimReidentifiedGuest } from './claim-reidentified-guest';
import { claimTemplateGuest } from './claim-template-guest';
import { pickCommittingStep } from './pick-committing-step';
import { requireWakeMemory } from './require-wake-memory';
import type { WakeOperation, WakeOperationDeps } from './types';
import { writeMemorySpent } from './write-memory-spent';
import { writeWakeRunning } from './write-wake-running';

type WakeStep = StepDefinition<WakeParams, ImpTransaction>;

// Launch is the only step that leaves a VM, so it alone has an undo. The resume step takes the
// imp's memory off its `sleep` tag in the transaction that starts it, and the guest step commits the imp's
// row in the transaction that ends it, so no restart leaves a guest that neither holds.
export function createWakeOperation(deps: Readonly<WakeOperationDeps>): WakeOperation {
  const timers = new Map<string, ReturnType<typeof createMarks>>();
  const pageHandlers = new Map<string, PageHandlerStats>();
  const survivors = new Map<string, VmSurvivedError>();
  const failures = new Map<string, Error>();

  const keepFailure = async <T>(operationId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      failures.set(operationId, toError(error));
      throw error;
    }
  };

  const readTimer = (operationId: string): ReturnType<typeof createMarks> => {
    const found = timers.get(operationId);

    if (found !== undefined) {
      return found;
    }

    const made = createMarks();

    timers.set(operationId, made);

    return made;
  };

  const launchVM = async (operationId: string, params: WakeParams, signal: AbortSignal) => {
    const memory = requireWakeMemory(params);

    // before the cgroup's limit lifts, so a lost lease leaves nothing to give back
    const lease = await readStepLease(deps.readLease, params);

    const launched = await deps
      .findVMs()
      .launch({ ...params, memory }, lease, () =>
        admitRecoveredWake(deps.findCalls(), params, signal, 'launch'),
      );

    readTimer(operationId).addMarks(launched);
  };

  const removeVM: WakeOperation['removeVM'] = async (operationId, vmID) => {
    try {
      await deps.findVMs().removeVM(vmID);
    } catch (error) {
      const survivor = findSurvivor(error);

      if (survivor !== null) {
        survivors.set(operationId, survivor);
      }

      throw error;
    }
  };

  const undoClaim: WakeOperation['undoClaim'] = async (ctx) => {
    const params = ctx.params;
    const by = params.leaseId === null ? { slot: params.slot } : { leaseId: params.leaseId };

    const stopAndRethrow = async (error: unknown): Promise<never> => {
      // a stop that fails too keeps the failure that made it necessary, beside its own
      try {
        await removeVM(ctx.operationId, params.vmId);
      } catch (stopError) {
        throw new AggregateError(
          [error, stopError],
          `${getErrorMessage(error)}; the VM did not stop: ${getErrorMessage(stopError)}`,
          { cause: stopError },
        );
      }

      // the VM is stopped, so the open operation holds no survivor, and its caller reads this
      failures.set(ctx.operationId, toError(error));
      throw error;
    };

    const lease = await deps.readLease(by).catch(stopAndRethrow);

    if (lease?.impId === params.impId) {
      await deps.closeLease(lease).catch(stopAndRethrow);
    }
  };

  // A VM that launched and never loaded its memory finished the launch step, and not the load step.
  const resolveLaunched = async (vmID: string, whenLaunched: 'rerun' | 'succeeded') => {
    const vms = deps.findVMs();

    const isUnfinished = await vms.removeUnfinishedLaunch(vmID);

    if (isUnfinished) {
      return 'rerun' as const;
    }

    const phase = await vms.inspect(vmID);

    return match(phase)
      .with('gone', () => 'rerun' as const)
      .with('launched', () => whenLaunched)
      .with('loaded', 'paused', 'running', () => 'succeeded' as const)
      .with('unresponsive', async () => {
        await vms.removeVM(vmID);

        return 'rerun' as const;
      })
      .exhaustive();
  };

  const launch: WakeStep = {
    onRestart: 'unknown',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;

        // A restart cuts a boot template's restore before its launch too, and nothing is pending
        // after one: the restore fails before anything spawns.
        if (params.template !== null && !deps.isDiskPending(params.impId)) {
          throw new Error(
            `no disk is pending for imp ${params.impId}, so a restart cut its boot template restore`,
          );
        }

        // before the spawn, so an undo finds the group of a launch that a restart cut
        await ctx.writeUndo({
          vmId: params.vmId,
          oomKills: deps.findCalls().readOomKills(params.impId) ?? 0,
        });

        await launchVM(ctx.operationId, params, ctx.signal);

        return {};
      }),
    resolve: (ctx) => resolveLaunched(ctx.params.vmId, 'succeeded'),
    undo: async (ctx) => {
      await removeVM(ctx.operationId, ctx.params.vmId);

      await deps.findCalls().releaseGrant(ctx.params.impId, ctx.params.vmId);
    },
  };

  const loadMemory: WakeStep = {
    onRestart: 'unknown',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const vms = deps.findVMs();
        const calls = deps.findCalls();
        const memory = requireWakeMemory(params);

        // a boot template's memory is loaded for one imp after another
        const isUsed =
          memory.artifactId === null ? false : await calls.probeMemoryUsed(memory.artifactId);

        if (isUsed) {
          throw new Error('a guest ran from this memory before the database was put back');
        }

        // A rerun may find the VM gone, which a launch under the same ID replaces, or a relaunch
        // that a kill cut before its page handler started. A kill before this step wrote its
        // record leaves no sign of a rerun, so the VM decides.
        const isUnfinished = await vms.removeUnfinishedLaunch(params.vmId);
        const phase = await vms.inspect(params.vmId);

        // The page handler of a dead VM waits up to 30 s for its Firecracker, in the cgroup that
        // the launch needs empty.
        if (!isUnfinished && phase === 'gone') {
          await vms.removeRemains(params.vmId);
        }

        if (isUnfinished || phase === 'gone') {
          await launchVM(ctx.operationId, params, ctx.signal);
        }

        // before the load, so a kill that the load causes shows against this count
        await ctx.writeUndo({ oomKills: calls.readOomKills(params.impId) ?? 0 });

        const lease = await readStepLease(deps.readLease, params);

        // before the admission, which another imp may lose its RAM to
        vms.checkSandbox(params, lease);

        if (params.template === null && !calls.hasGrant(params.vmId)) {
          await admitRecoveredWake(calls, params, ctx.signal, 'loadMemory');

          await vms.liftLimit(params);
        }

        await vms.loadMemory({ ...params, memory }, lease);

        // a template's restore marks the load apart from the resume that follows
        if (params.template !== null) {
          readTimer(ctx.operationId).setMark('load');
        }

        return {};
      }),
    resolve: (ctx) => resolveLaunched(ctx.params.vmId, 'rerun'),
  };

  const resume: WakeStep = {
    onRestart: 'unknown',

    // The memory is spent in the transaction that records the start, after a read that finds the
    // lease still held.
    start: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const artifactId = requireWakeMemory(ctx.params).artifactId;

        await readStepLease(deps.readLease, ctx.params);

        // a boot template's files are shared, and no `sleep` tag names them
        return artifactId === null
          ? undefined
          : (trx: ImpTransaction) =>
              writeMemorySpent(trx, {
                impID: ctx.params.impId,
                artifactID: artifactId,
                at: deps.now(),
              });
      }),
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const vms = deps.findVMs();
        const calls = deps.findCalls();

        if (params.template === null && !calls.hasGrant(params.vmId)) {
          await admitRecoveredWake(calls, params, ctx.signal, 'resume');
        }

        // A restart after the start recorded skips start, so the run checks the lease again.
        await readStepLease(deps.readLease, params);

        const memory = requireWakeMemory(params);

        // a boot template's memory stays as it is, for the next imp
        if (memory.artifactId !== null) {
          await calls.writeMemoryUsed(memory.memFile, memory.artifactId);
        }

        await vms.resume(params);
        await vms.applyLimit(params);

        const mark = params.template === null ? 'load' : 'resume';

        readTimer(ctx.operationId).setMark(mark);

        return {};
      }),
    resolve: async (ctx) => {
      const vms = deps.findVMs();

      const phase = await vms.inspect(ctx.params.vmId);

      return match(phase)
        .with('loaded', 'paused', () => 'rerun' as const)
        .with('running', async () => {
          // the restart cut the wake before it gave the limit back
          await vms.applyLimit(ctx.params);

          return 'succeeded' as const;
        })
        .with('gone', 'launched', 'unresponsive', () => 'fail' as const)
        .exhaustive();
    },
  };

  const waitForGuest: WakeStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, async (): Promise<StepOutput<ImpTransaction>> => {
        const params = ctx.params;
        const timer = readTimer(ctx.operationId);

        // a boot template's parked agent is sent no `resumed`, and its caller commits the row
        if (params.template !== null) {
          const parked = await deps.findVMs().waitForParkedGuest(params);

          timer.addMarks(parked.timings);

          return {};
        }

        const guest = await deps.findVMs().waitForGuest(params);

        timer.addMarks(guest.timings);

        // The memory reopens the drive the VM booted from, so its agent answers with the version it
        // had then, and any other version is another guest.
        if (
          params.expectedAgentVersion !== null &&
          guest.agentVersion !== params.expectedAgentVersion
        ) {
          throw new WrongGuestError(
            `the agent answered as ${guest.agentVersion}, not ${params.expectedAgentVersion}`,
          );
        }

        if (guest.pageHandler !== undefined) {
          pageHandlers.set(ctx.operationId, guest.pageHandler);
        }

        const seen = {
          firecrackerVersion: guest.firecrackerVersion,
          agentVersion: guest.agentVersion,
          bootId: guest.bootId ?? null,
        };

        if (pickCommittingStep(params.claim) === 'claimGuest') {
          // the claim step reads what the guest was before it takes its new identity
          await ctx.writeUndo(seen);

          return {};
        }

        const marks = { ...timer.marks };

        return {
          result: seen,
          write: (trx) =>
            writeWakeRunning(trx, {
              params,
              at: deps.now(),
              firecrackerVersion: guest.firecrackerVersion,
              marks,
            }),
        };
      }),
  };

  const readSeenGuest = async (operationId: string): Promise<z.infer<typeof SeenGuestSchema>> => {
    const operation = await deps.readOperation(operationId);

    const wait = operation?.steps.find((step) => step.name === 'waitForGuest');

    return SeenGuestSchema.parse(wait?.undoRecord);
  };

  // A claim that fails after it opened the lease shuts it again in its undo. A boot template's
  // restore takes the template branch, which its caller commits.
  const claimGuest: WakeStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, () => {
        const timer = readTimer(ctx.operationId);

        if (ctx.params.claim?.kind === 'template') {
          return claimTemplateGuest({ ...deps, timer }, ctx);
        }

        return claimReidentifiedGuest({ ...deps, readSeenGuest, timer }, ctx);
      }),

    // a guest never runs on an open ruleset that this undo could not close: a failure stops the
    // VM first, which the launch step's undo, behind this one, would only reach on a retry
    undo: (ctx) => undoClaim(ctx),
  };

  const wakeSteps = { launch, loadMemory, resume };

  const definition = defineOperation<WakeParams, ImpTransaction>({
    kind: WAKE_KIND,
    isStopWork: true,
    parseParams: (value) => WakeParamsSchema.parse(value),
    steps: { ...wakeSteps, waitForGuest },
  });

  const claimDefinition = defineOperation<WakeParams, ImpTransaction>({
    kind: CLAIM_WAKE_KIND,
    isStopWork: true,
    parseParams: (value) => WakeParamsSchema.parse(value),
    steps: { ...wakeSteps, waitForGuest, claimGuest },
  });

  const templateDefinition = defineOperation<WakeParams, ImpTransaction>({
    kind: TEMPLATE_RESTORE_KIND,
    isStopWork: true,
    parseParams: (value) => WakeParamsSchema.parse(value),
    steps: {
      launch: failOnRestart(launch),
      loadMemory: failOnRestart(loadMemory),
      resume: failOnRestart(resume),
      waitForGuest: failOnRestart(waitForGuest),
      claimGuest: failOnRestart(claimGuest),
    },
  });

  return {
    definition,
    claimDefinition,
    templateDefinition,
    readRun: (operationId) => ({
      timings: { ...timers.get(operationId)?.marks },
      pageHandler: pageHandlers.get(operationId),
    }),
    findSurvivor: (operationId) => survivors.get(operationId),
    findFailure: (operationId) => failures.get(operationId),
    removeVM,
    undoClaim,
    removeRecords: (operationId) => {
      timers.delete(operationId);
      pageHandlers.delete(operationId);
      survivors.delete(operationId);
      failures.delete(operationId);
    },
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// A boot template's restore runs the claim wake's steps, and a restart fails each of them: the
// parked agent's claim cannot be sent twice, and nobody would commit a restore that a restart cut.
function failOnRestart(step: WakeStep): WakeStep {
  return {
    onRestart: 'fail',
    run: step.run,
    ...(step.start !== undefined && { start: step.start }),
    ...(step.undo !== undefined && { undo: step.undo }),
  };
}
