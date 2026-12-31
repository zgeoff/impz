import { existsSync, statSync } from 'node:fs';
import type { StepDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { createMarks } from '../../../platform/process/create-marks';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import { findSurvivor } from '../../../vm/runtime/find-survivor';
import type { SleepParams } from '../../../vm/runtime/sleep-params';
import { buildSleepTag } from '../../../vm/sleep/build-sleep-tag';
import { SnapshotMetaSchema } from '../../../vm/sleep/snapshot-meta';
import { buildSnapshotPaths } from '../../../vm/storage/build-imp-paths';
import type { SnapshotPaths } from '../../../vm/storage/build-imp-paths';
import { buildSleepStageKey } from '../../../vm/storage/build-sleep-stage-key';
import { writeImpFact } from '../../state/write-imp-fact';
import { defineSleeps } from './define-sleeps';
import type { SleepOperation, SleepOperationDeps } from './types';

type SleepStep = StepDefinition<SleepParams, ImpTransaction>;

const OomRecordSchema = z.object({ oomKills: z.number() });

// Each step states what a restart does to it. The memory files stay in a staging folder until the
// commit makes them the imp's `sleep` artifact in the transaction that marks the imp asleep, so no
// restart leaves an imp asleep with no memory.
export function createSleepOperation(deps: Readonly<SleepOperationDeps>): SleepOperation {
  const timers = new Map<string, ReturnType<typeof createMarks>>();
  const survivors = new Map<string, VmSurvivedError>();
  const failures = new Map<string, Error>();
  const live = new Set<string>();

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
    const timer = timers.get(operationId) ?? createMarks();

    timers.set(operationId, timer);

    return timer;
  };

  const readOomKillsBefore = (impId: string, record: unknown): number => {
    const kept = OomRecordSchema.safeParse(record);

    return kept.success ? kept.data.oomKills : (deps.findCalls().readOomKills(impId) ?? 0);
  };

  // A sleep that a restart cut and recovery undid has no caller to report a kill by the memory
  // limit, so the undo ends the imp with it. A sleep of this process reports it to its caller.
  const stopKilledImp = async (
    operationId: string,
    params: SleepParams,
    record: unknown,
  ): Promise<void> => {
    const calls = deps.findCalls();
    const before = OomRecordSchema.safeParse(record);
    const kills = calls.readOomKills(params.impId);

    if (
      live.has(params.impId) ||
      params.commit === null ||
      !before.success ||
      kills === null ||
      kills <= before.data.oomKills
    ) {
      return;
    }

    getImpdLogger('imps')
      .with({ imp: params.impId, operation: operationId })
      .warning('its memory limit killed the VM during a sleep that a restart cut');

    await calls.stopOomKilledImp(params.impId, params.vmId);
  };

  const stopVM = async (operationId: string, vmID: string): Promise<void> => {
    try {
      await deps.findVMs().stop(vmID);
    } catch (error) {
      const survivor = findSurvivor(error);

      if (survivor !== null) {
        survivors.set(operationId, survivor);
      }

      throw error;
    }

    // a retry that stops the VM ends the survivor that an earlier stop left, and its failure
    if (survivors.delete(operationId)) {
      failures.delete(operationId);
    }
  };

  // where this sleep's snapshot goes: the folder that its operation ID names for a sleep that
  // commits an artifact
  const openTarget = async (operationId: string, params: SleepParams): Promise<SnapshotPaths> => {
    if (params.target !== null) {
      return params.target;
    }

    const stage = await deps.storage.openStage(buildStageKey(operationId, params));

    return buildSnapshotPaths(stage);
  };

  const dropStage = async (operationId: string, params: SleepParams): Promise<void> => {
    if (params.target === null) {
      await deps.storage.removeArtifact(buildStageKey(operationId, params));

      return;
    }

    deps.findVMs().removeFiles(params.target);
  };

  // rerun: it only reads, and a VM that cannot be read is refused before anything changes
  const checkMemory: SleepStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        await deps.findVMs().checkMemory(ctx.params.vmId);

        return {};
      }),
  };

  // Rerun: it writes only the sleep's staging folder, which a rerun writes again. The step owns the
  // limit: its undo record comes before the lift, so a failure at any point gives the limit back to
  // a guest that still runs.
  const copyMemoryBase: SleepStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const vms = deps.findVMs();
        const timer = readTimer(ctx.operationId);

        // the count before the sleep, which a rerun keeps from the first run
        const oomKills = readOomKillsBefore(params.impId, ctx.undoRecord);

        await ctx.writeUndo({ oomKills });
        await vms.liftLimits(params);

        const target = await openTarget(ctx.operationId, params);

        const stageKey = buildStageKey(ctx.operationId, params);
        const memory = params.base;

        const wokenFrom = memory && {
          artifactId: memory.artifactId,
          clone: () => deps.storage.cloneMemory(memory.storageKey, stageKey),
        };

        const base = await vms.copyMemoryBase(params, target, wokenFrom);

        // before the pause, so a refusal leaves the guest running
        if (base.snapshotType === 'Full') {
          await deps.findCalls().commitSnapshotPool(params.impId, params.vmId);
        }

        if (Object.keys(base.timings).length > 0) {
          timer.addMarks(base.timings);
        }

        return {};
      }),
    undo: async (ctx) => {
      const params = ctx.params;
      const vms = deps.findVMs();

      await dropStage(ctx.operationId, params);

      const phase = await vms.inspect(params.vmId);

      if (phase === 'gone') {
        await stopKilledImp(ctx.operationId, params, ctx.undoRecord);

        await deps.findCalls().writeVmEnd({
          impID: params.impId,
          vmID: params.vmId,
          kind: 'sleep',
          how: vms.probeStopped(params.vmId) ? 'stopped' : 'lost',
          recovered: !live.has(params.impId),
        });

        return;
      }

      await vms.applyLimit(params);
    },
  };

  // Rerun: a pause that landed leaves the VM paused. The undo record comes first, because a pause
  // that times out may still land.
  const pause: SleepStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const vmID = ctx.params.vmId;
        const vms = deps.findVMs();
        const isRerun = ctx.undoRecord !== null;

        await ctx.writeUndo({});

        const phase = isRerun ? await vms.inspect(vmID) : 'running';

        if (phase !== 'paused') {
          await vms.pause(vmID);
        }

        readTimer(ctx.operationId).setMark('pause');

        return {};
      }),

    // The guest runs again once admission has its RAM. A live sleep's imp holds its admission. A
    // refusal leaves the VM paused, for the startup reconcile to resume once admission has room.
    undo: async (ctx) => {
      const params = ctx.params;
      const vms = deps.findVMs();
      const calls = deps.findCalls();
      const isLive = live.has(params.impId);

      const phase = await vms.inspect(params.vmId);

      if (
        phase === 'gone' ||
        (phase === 'unresponsive' && !isLive && vms.probeSharedSocket(params.vmId))
      ) {
        return;
      }

      // an imp that is not running keeps its VM paused, so no guest writes its disk
      if (!(await calls.probeRunningVm(params.impId, params.vmId))) {
        return;
      }

      if (!isLive) {
        try {
          await calls.admitImp(params.impId, {
            handle: buildFirecrackerHandle(params.vmId),
            hugePages: calls.readHugePages(params.impId),
          });
        } catch (error) {
          getImpdLogger('imps')
            .with({ imp: params.impId })
            .warning('could not admit its paused VM: {error}; it stays paused', {
              error: getErrorMessage(error),
            });

          return;
        }
      }

      try {
        await vms.resume(params.vmId);
      } catch {
        // a VM that neither resumes nor stops is a survivor
        await stopVM(ctx.operationId, params.vmId);
      }
    },
  };

  // Fail: a restart that cuts the snapshot leaves files that nothing vouches for, and the VM
  // resumes. The undo record comes first, so the undo drops what the cut left.
  const writeMemory: SleepStep = {
    onRestart: 'fail',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        await ctx.writeUndo({});

        const target = await openTarget(ctx.operationId, ctx.params);

        await deps.findVMs().writeMemory(ctx.params.vmId, target);

        readTimer(ctx.operationId).setMark('snapshot');

        return {};
      }),

    // a snapshot that failed late may have cleared the dirty page log, so the memory that the VM
    // woke from is no base any more, and the next sleep takes a full snapshot
    undo: async (ctx) => {
      await dropStage(ctx.operationId, ctx.params);

      if (ctx.params.base !== null) {
        deps.findVMs().loseBase(ctx.params.impId, ctx.params.base.artifactId);
      }
    },
  };

  // Rerun: a stop of a gone VM does nothing. Its undo record comes first, so a stop that fails
  // halfway is undone by stopping again: the teardown has begun, so the guest never resumes, and a
  // VM that will not stop is a survivor with the pause still on it.
  const stop: SleepStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        if (!isForced(ctx.params)) {
          await ctx.writeUndo({});
        }

        await stopVM(ctx.operationId, ctx.params.vmId);

        readTimer(ctx.operationId).setMark('kill');

        return {};
      }),
    undo: (ctx) => stopVM(ctx.operationId, ctx.params.vmId),
  };

  // Rerun: it makes the staged files the sleep artifact, and a rerun finds that artifact. The
  // artifact lands before the row that marks the imp asleep.
  const commitMemory: SleepStep = {
    onRestart: 'rerun',
    run: (ctx) =>
      keepFailure(ctx.operationId, async () => {
        const params = ctx.params;
        const vms = deps.findVMs();
        const calls = deps.findCalls();
        const stageKey = buildStageKey(ctx.operationId, params);
        const timer = readTimer(ctx.operationId);

        // A rerun after the staged folder became the artifact finds the folder gone, and the flush
        // behind it done: opening the folder again would only make an empty one.
        const stagedMem = await deps.storage.openPart(stageKey, 'mem');

        if (params.commit === null || existsSync(stagedMem)) {
          const target = await openTarget(ctx.operationId, params);

          const stoppedImpID = isForced(params) ? params.impId : undefined;

          const committed = await vms.commitMemory(params.vmId, target, stoppedImpID);

          timer.addMarks(committed);
        }

        const commit = params.commit;

        if (commit === null) {
          return {};
        }

        // the meta parses as the snapshot meta that every reader reads it as
        const meta = { ...commit.meta, createdAt: deps.now() };

        SnapshotMetaSchema.parse(meta);

        const artifact = await deps.artifacts.commitStaged({
          kind: 'sleep',
          origin: { impId: params.impId },
          operationId: ctx.operationId,
          stageKey,
          parts: ['vmstate', 'mem'],
          meta,
          tag: buildSleepTag(params.impId),

          // the guest that mapped a boot template is gone once its memory is the sleep's
          releaseKinds: [{ kind: 'boot-template', holder: `imp:${params.impId}` }],
          releases:
            params.base === null
              ? []
              : [{ artifactId: params.base.artifactId, holder: `imp:${params.impId}` }],
        });

        const committedMem = await deps.storage.openPart(artifact.storageKey, 'mem');

        const unexpected = !vms.probeStopped(params.vmId);

        calls.sampleKernelFault();

        const fault = calls.readKernelFault(!live.has(params.impId));
        const memFileMib = readDiskMib(committedMem);
        const marks = { ...timer.marks };

        return {
          write: async (trx) => {
            const changed = await writeImpFact(trx, {
              id: params.impId,
              at: deps.now(),
              fact: {
                kind: 'sleeping',
                fault,
                unexpected,
                vmID: params.vmId,
                detail: {
                  trigger: commit.trigger,
                  durationMs: sumMarks(marks),
                  prepareMs: commit.prepareMs,
                  steps: marks,
                  memFileMib,
                },
                sleptAt: new Date(deps.now()),
              },
            });

            if (changed === null) {
              throw new Error(`imp ${params.impId} changed while its sleep ran`);
            }
          },
        };
      }),
  };

  // Rerun: a group that is gone is left alone. It follows the commit, so a restart that cuts the
  // sleep between the two finishes the removal, and the record of a dead group never outlives a
  // sleeping imp.
  const removeGroup: SleepStep = {
    onRestart: 'rerun',
    run: async (ctx) => {
      await deps.findVMs().removeGroup(ctx.params.vmId);

      return {};
    },
  };

  const definitions = defineSleeps(
    { checkMemory, copyMemoryBase, pause, writeMemory, stop, commitMemory, removeGroup },
    deps.prepareSleepRows,
  );

  return {
    ...definitions,
    readTimings: (operationId) => ({ ...timers.get(operationId)?.marks }),
    findSurvivor: (operationId) => survivors.get(operationId),
    findFailure: (operationId) => failures.get(operationId),
    markLive: (impId) => {
      live.add(impId);
    },
    forgetLive: (impId) => {
      live.delete(impId);
    },
    removeRecords: (operationId) => {
      timers.delete(operationId);
      survivors.delete(operationId);
      failures.delete(operationId);
    },
  };
}

function buildStageKey(operationId: string, params: SleepParams): string {
  return buildSleepStageKey(params.impId, operationId);
}

function isForced(params: SleepParams): boolean {
  return 'notice' in params;
}

function readDiskMib(path: string): number {
  try {
    return Math.round((statSync(path).blocks * 512) / 1_048_576);
  } catch {
    return 0;
  }
}

function sumMarks(marks: Readonly<Record<string, number>>): number {
  return Object.values(marks).reduce((total, markMs) => total + markMs, 0);
}
