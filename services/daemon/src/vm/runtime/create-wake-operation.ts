import { defineOperation } from '@impz/durable';
import type { Operation, OperationDefinition, StepDefinition, StepOutput } from '@impz/durable';
import { match } from 'ts-pattern';
import type * as z from 'zod';
import { pickGuestNic } from '../../host-net/leases/pick-guest-nic';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import { createMarks } from '../backends/firecracker/setup-vm';
import type { UffdStats } from '../backends/firecracker/start-uffd-handler';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { buildSleepTag } from '../sleep/build-sleep-tag';
import { removeHold } from '../storage/artifacts/remove-hold';
import type { ImpVmPaths } from '../storage/vm-paths';
import { claimReidentifiedGuest } from './claim-reidentified-guest';
import { claimTemplateGuest } from './claim-template-guest';
import type { Group } from './create-group-finder';
import { createGroupStopper } from './create-group-stopper';
import type { GroupStopper } from './create-group-stopper';
import { pickCommittingStep } from './pick-committing-step';
import { pickRestorePlan } from './pick-restore-plan';
import { readStepLease } from './read-step-lease';
import type { ReadLease } from './read-step-lease';
import { requireForkSandbox } from './require-fork-sandbox';
import { requireWakeMemory } from './require-wake-memory';
import { resumeWakeVm } from './resume-wake-vm';
import { toWakePlacement } from './to-wake-placement';
import type { WakeDependencies } from './types';
import type { VmPlacement } from './vm-runtime';
import type { VmSteps } from './vm-steps';
import {
  CLAIM_WAKE_KIND,
  SeenGuestSchema,
  TEMPLATE_RESTORE_KIND,
  WAKE_KIND,
  WakeParamsSchema,
} from './wake-params';
import type { WakeParams } from './wake-params';
import { writeWakeRunning } from './write-wake-running';
import { WrongGuestError } from './wrong-guest-error';

export interface WakeOperationDeps {
  readonly steps: VmSteps;
  readonly groups: GroupIndex;
  readonly firecrackerBin: string;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly describeFailure: VmRunner['describeFailure'];
  readonly wake: WakeDependencies;
  readonly now: () => number;

  // each step makes the cgroup and the jail again from the params, so a wake that a restart cut
  // can launch without the objects of the process that queued it
  readonly setupCgroup: (placement: VmPlacement) => ImpCgroup | null;
  readonly applyCgroupLimit: (placement: VmPlacement) => void;
  readonly findJail: (placement: VmPlacement) => JailUser | null;
  readonly readLease: ReadLease;

  // opens the lease that the claim step found, once the guest has its new identity
  readonly openLease: (lease: SlotLease) => Promise<void>;

  // shuts the lease again, for a claim that opened it and then failed
  readonly closeLease: (lease: SlotLease) => Promise<void>;

  // reads the operation that a step belongs to, for what an earlier step left in its undo record
  readonly readOperation: (id: string) => Promise<Operation | null>;

  // resolves with the size of the imp's disk once it exists, for a boot template's restore, whose
  // caller makes the disk while the VM launches; throws when no disk is pending, as after a restart
  readonly awaitDisk: (impId: string) => Promise<number>;

  // whether a disk is pending, which a boot template's restore checks before it launches
  readonly isDiskPending: (impId: string) => boolean;
}

type WakeStep = StepDefinition<WakeParams, ImpTransaction>;

interface WakeRun {
  readonly timings: Readonly<Record<string, number>>;
  readonly pageHandler: UffdStats | undefined;
}

export interface WakeOperation {
  readonly definition: OperationDefinition<WakeParams, ImpTransaction>;

  // the wake whose guest takes a new identity: the same steps, then the claim
  readonly claimDefinition: OperationDefinition<WakeParams, ImpTransaction>;

  // the restore of a boot template into a new imp, whose caller commits the imp's row
  readonly templateDefinition: OperationDefinition<WakeParams, ImpTransaction>;

  // what the wake that ran in this process measured, by operation
  readonly readRun: (operationId: string) => WakeRun;

  // the survivor that a failed undo found, and the error that a step threw, which only this process
  // knows: a wake that a restart cut has neither, and its row says what happened
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;
  readonly findFailure: (operationId: string) => Error | undefined;
  readonly removeRecords: (operationId: string) => void;

  // stops the processes of a VM that a run which threw left behind, and keeps the survivor when the
  // stop fails
  readonly stopGroup: GroupStopper['stopGroup'];

  // shuts the lease that a claim opened, which a run that threw before it settled left open
  readonly undoClaim: GroupStopper['undoClaim'];

  // The live wake asks admission before it queues the operation, so its resume step finds the imp
  // admitted in this process. A wake that a restart cut has no such mark, and its resume asks.
  readonly markAdmitted: (impId: string) => void;
  readonly forgetAdmitted: (impId: string) => void;
}

// Launch is the only step that leaves a VM, so it alone has an undo. The resume step takes the
// imp's memory off its `sleep` tag in the transaction that starts it, and the guest step commits the imp's
// row in the transaction that ends it, so no restart leaves a guest that neither holds.
export function createWakeOperation(deps: Readonly<WakeOperationDeps>): WakeOperation {
  const timers = new Map<string, ReturnType<typeof createMarks>>();
  const pageHandlers = new Map<string, UffdStats>();
  const survivors = new Map<string, VmSurvivedError>();
  const failures = new Map<string, Error>();
  const admitted = new Set<string>();

  // the cgroup that this process made at the launch, which spares the later steps a second setup;
  // a wake that a restart cut finds none and makes the cgroup again
  const cgroups = new Map<string, ImpCgroup | null>();

  const applyLimit = async (operationId: string, params: WakeParams): Promise<void> => {
    const cached = cgroups.get(operationId);

    if (cached !== undefined) {
      cached?.applyLimit();

      return;
    }

    deps.applyCgroupLimit(toWakePlacement(params));

    // the new setup sized the memory limit to the guest without what it held plugged
    await deps.wake.limitGuestMemory(params.impId);
  };

  const keepFailure = async <T>(operationId: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));

      failures.set(operationId, failure);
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

  const readFailure = (params: WakeParams, error: unknown): Error => {
    const failure = deps.describeFailure(deps.findVmPaths(params.impId), error, 'wake');

    return new Error(`wake failed: ${failure.reason}\n${failure.logTail}`, { cause: error });
  };

  // the failure is read before the undo stops the VM, which removes what explains it
  const runStep = async <T>(params: WakeParams, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw readFailure(params, error);
    }
  };

  const launchVm = async (operationId: string, params: WakeParams): Promise<void> => {
    const memory = requireWakeMemory(params);
    const placement = toWakePlacement(params);

    // before the cgroup's limit lifts, so a lost lease leaves nothing to give back
    const lease = await readStepLease(deps.readLease, params);

    const nic = pickGuestNic(lease);
    const jail = requireForkSandbox(params, deps.findJail(placement), nic.netns);
    const cgroup = deps.setupCgroup(placement);

    cgroups.set(operationId, cgroup);

    // The load restores what the guest held plugged, so the host limit allows it first. A boot
    // template's guest held nothing plugged.
    if (params.template === null) {
      await deps.wake.limitGuestMemory(params.impId);

      cgroup?.liftLimit();
    }

    try {
      const launched = await deps.steps.launch({
        vmId: params.vmId,
        impId: params.impId,
        firecrackerBin: deps.firecrackerBin,
        cgroup,
        jail,
        readOnlyFiles: [...params.readOnlyFiles, memory.vmstate, memory.memFile],
        hasPageHandler: params.hugePages === '2M',
        netns: nic.netns,
        ...pickRestorePlan(params, memory, deps.findVmPaths(params.impId), nic).launch,
      });

      readTimer(operationId).addMarks(launched);
    } catch (error) {
      cgroup?.applyLimit();

      // a launch that spawned and then failed, such as a page handler that did not start, left
      // processes that its undo cleans up, and the failure says why they failed; one that never
      // spawned left nothing
      const group = deps.findGroup(buildFirecrackerHandle(params.vmId));

      throw group !== null && group.pid !== null ? readFailure(params, error) : error;
    }
  };

  const stopper = createGroupStopper(deps, { survivors, failures });
  const stopGroup = stopper.stopGroup;
  const stopUnfinishedLaunch = stopper.stopUnfinishedLaunch;
  const undoClaim = stopper.undoClaim;

  const launch: WakeStep = {
    onRestart: 'unknown',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        // A restart cuts a boot template's restore before its launch too, and nothing is pending
        // after one: the restore fails before anything spawns.
        if (ctx.params.template !== null && !deps.isDiskPending(ctx.params.impId)) {
          throw new Error(
            `no disk is pending for imp ${ctx.params.impId}, so a restart cut its boot template restore`,
          );
        }

        // before the spawn, so an undo finds the group of a launch that a restart cut
        await ctx.writeUndo({
          vmId: ctx.params.vmId,
          oomKills: deps.wake.readOomKills(ctx.params.impId) ?? 0,
        });

        await launchVm(ctx.operationId, ctx.params);

        return {};
      }),
    resolve: async (ctx) => {
      const handle = buildFirecrackerHandle(ctx.params.vmId);

      const isUnfinished = await stopUnfinishedLaunch(handle);

      if (isUnfinished) {
        return 'rerun' as const;
      }

      const phase = await deps.steps.inspect(handle);

      return match(phase)
        .with('gone', () => 'rerun' as const)
        .with('launched', 'loaded', 'paused', 'running', () => 'succeeded' as const)
        .with('unresponsive', async () => {
          await stopGroup(handle, null);

          return 'rerun' as const;
        })
        .exhaustive();
    },
    undo: async (ctx) => {
      const handle = buildFirecrackerHandle(ctx.params.vmId);
      const wasLaunched = deps.findGroup(handle) !== null;

      await stopGroup(handle, ctx.operationId);

      // the load lifted the limit, and a guest that stays asleep has none to give back
      if (wasLaunched) {
        await applyLimit(ctx.operationId, ctx.params);
      }
    },
  };

  const loadMemory: WakeStep = {
    onRestart: 'unknown',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const handle = buildFirecrackerHandle(params.vmId);

        // A rerun may find the VM gone, which a launch under the same ID replaces, or a relaunch
        // that a kill cut before its page handler started. A kill before this step wrote its
        // record leaves no sign of a rerun, so the VM decides.
        const isUnfinished = await stopUnfinishedLaunch(handle);
        const phase = await deps.steps.inspect(handle);

        if (isUnfinished || phase === 'gone') {
          await launchVm(ctx.operationId, params);
        }

        // before the load, so a kill that the load causes shows against this count
        await ctx.writeUndo({ oomKills: deps.wake.readOomKills(params.impId) ?? 0 });

        // A guest in a namespace has its NIC on the namespace's tap, and an imp that woke from
        // a host tap before has the host tap's name in its snapshot.
        const lease = await readStepLease(deps.readLease, params);

        const nic = pickGuestNic(lease);

        requireForkSandbox(params, deps.findGroup(handle)?.record.jailUid, nic.netns);

        const memory = requireWakeMemory(params);

        const plan = {
          vmstate: memory.vmstate,
          memFile: memory.memFile,
          ...pickRestorePlan(params, memory, deps.findVmPaths(params.impId), nic).load,
        };

        await runStep(params, () => deps.steps.loadMemory(handle, plan));

        // a template's restore marks the load apart from the resume that follows
        if (params.template !== null) {
          readTimer(ctx.operationId).setMark('load');
        }

        return {};
      }),
    resolve: async (ctx) => {
      const handle = buildFirecrackerHandle(ctx.params.vmId);

      const isUnfinished = await stopUnfinishedLaunch(handle);

      if (isUnfinished) {
        return 'rerun' as const;
      }

      const phase = await deps.steps.inspect(handle);

      return match(phase)
        .with('gone', 'launched', () => 'rerun' as const)
        .with('loaded', 'paused', 'running', () => 'succeeded' as const)
        .with('unresponsive', async () => {
          await stopGroup(handle, null);

          return 'rerun' as const;
        })
        .exhaustive();
    },
  };

  // A restart cut this wake, so admission sleeps no other imp for it. No guest ran yet, so a refusal
  // puts the memory back on its `sleep` tag and leaves the imp asleep.
  const admitCutWake = async (params: WakeParams): Promise<void> => {
    const artifactId = requireWakeMemory(params).artifactId;

    try {
      await deps.wake.admitImp(params.impId, {
        hugePages: params.hugePages,
        maySleepImps: false,
        handle: buildFirecrackerHandle(params.vmId),
      });
    } catch (error) {
      if (artifactId !== null) {
        await deps.wake.restoreMemory(params.impId, artifactId);
      }

      throw error;
    }

    // an impd that died after it put the tag back left it on, and the guest is about to run
    if (artifactId !== null) {
      await deps.wake.spendMemory(params.impId, artifactId);
    }
  };

  const resume: WakeStep = {
    onRestart: 'unknown',

    // A guest may run from here on and write the disk, so the memory loses its `sleep` tag in
    // the transaction that records the start, after a read that finds the lease still held.
    // The wake's hold keeps the files as the guest's base until the next sleep commits.
    start: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const artifactId = requireWakeMemory(ctx.params).artifactId;

        await readStepLease(deps.readLease, ctx.params);

        // a boot template's files are shared, and no `sleep` tag names them
        return artifactId === null
          ? undefined
          : async (trx: ImpTransaction) => {
              await removeHold(trx, artifactId, {
                tag: buildSleepTag(ctx.params.impId),
              });
            };
      }),
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;

        if (!admitted.delete(params.impId)) {
          await admitCutWake(params);
        }

        // A restart after the start recorded skips start, so the run checks the lease again.
        await readStepLease(deps.readLease, params);

        const memory = requireWakeMemory(params);

        // a boot template's memory stays as it is, for the next imp
        if (memory.artifactId !== null) {
          await deps.wake.writeMemoryUsed(memory.memFile, memory.artifactId);
        }

        await runStep(params, () => resumeWakeVm(deps, params));
        await applyLimit(ctx.operationId, params);

        const mark = params.template === null ? 'load' : 'resume';

        readTimer(ctx.operationId).setMark(mark);

        return {};
      }),
    resolve: async (ctx) => {
      const phase = await deps.steps.inspect(buildFirecrackerHandle(ctx.params.vmId));

      return match(phase)
        .with('loaded', 'paused', () => 'rerun' as const)
        .with('running', async () => {
          // the restart cut the wake before it gave the limit back
          await applyLimit(ctx.operationId, ctx.params);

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
          const parked = await runStep(params, () =>
            deps.steps.waitForParkedGuest(buildFirecrackerHandle(params.vmId)),
          );

          timer.addMarks(parked.timings);

          return {};
        }

        const guest = await runStep(params, () =>
          deps.steps.waitForGuest(buildFirecrackerHandle(params.vmId), {
            kind: 'wake',
            hasPageHandler: params.hugePages === '2M',
          }),
        );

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

        if (pickCommittingStep(params.claim) === 'claimGuest') {
          // the claim step reads what the guest was before it takes its new identity
          await ctx.writeUndo({
            firecrackerVersion: guest.firecrackerVersion,
            agentVersion: guest.agentVersion,
            bootId: guest.bootId ?? null,
          });

          return {};
        }

        const marks = { ...timer.marks };

        return {
          result: {
            firecrackerVersion: guest.firecrackerVersion,
            agentVersion: guest.agentVersion,
            bootId: guest.bootId ?? null,
          },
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
          return claimTemplateGuest({ ...deps, timer, runStep }, ctx);
        }

        return claimReidentifiedGuest({ ...deps, readSeenGuest, timer, runStep }, ctx);
      }),

    // a guest never runs on an open ruleset that this undo could not close: a failure stops the
    // VM first, which the launch step's undo, behind this one, would only reach on a retry
    undo: (ctx) => undoClaim(ctx),
  };

  const wakeSteps = { launch, loadMemory, resume };

  const definition = defineOperation<WakeParams, ImpTransaction>({
    kind: WAKE_KIND,
    parseParams: (value) => WakeParamsSchema.parse(value),
    steps: { ...wakeSteps, waitForGuest },
  });

  const claimDefinition = defineOperation<WakeParams, ImpTransaction>({
    kind: CLAIM_WAKE_KIND,
    parseParams: (value) => WakeParamsSchema.parse(value),
    steps: { ...wakeSteps, waitForGuest, claimGuest },
  });

  const templateDefinition = defineOperation<WakeParams, ImpTransaction>({
    kind: TEMPLATE_RESTORE_KIND,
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
    markAdmitted: (impId) => {
      admitted.add(impId);
    },
    forgetAdmitted: (impId) => {
      admitted.delete(impId);
    },
    stopGroup,
    undoClaim,
    removeRecords: (operationId) => {
      timers.delete(operationId);
      pageHandlers.delete(operationId);
      survivors.delete(operationId);
      failures.delete(operationId);
      cgroups.delete(operationId);
    },
  };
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
