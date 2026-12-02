import { rmSync, statSync } from 'node:fs';
import { defineOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import { writeImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { SnapshotType } from '../backends/firecracker/firecracker-client';
import { createMarks } from '../backends/firecracker/setup-vm';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { SnapshotMetaSchema, writeSnapshotMeta } from '../sleep/snapshot-meta';
import type { ImpVmPaths } from '../storage/vm-paths';
import { findSurvivor } from './find-survivor';
import { SLEEP_KIND, SleepParamsSchema } from './sleep-params';
import type { SleepParams } from './sleep-params';
import { snapshotTypeFile } from './snapshot-type-file';
import type { WakeDependencies } from './types';
import type { VmPlacement } from './vm-runtime';
import type { VmSteps } from './vm-steps';

export interface SleepOperationDeps {
  readonly steps: VmSteps;
  readonly findVmPaths: (impId: string) => ImpVmPaths;

  // impd's clock, which stamps the event that the last step's write appends
  readonly now: () => number;
  readonly wake: WakeDependencies;

  // takes the dead group's record and its jail away once the commit has landed; a group that is
  // already gone is left alone
  readonly removeGroup: (handle: VmHandle) => Promise<void>;

  // each step makes the cgroup again from the params, so a sleep that a restart cut can lift and
  // restore the limit without the objects of the process that queued it
  readonly setupCgroup: (placement: VmPlacement) => ImpCgroup | null;
}

interface SleepOperation {
  readonly definition: OperationDefinition<SleepParams, ImpTransaction>;

  // what the sleep that ran in this process measured, by operation
  readonly readTimings: (operationId: string) => Readonly<Record<string, number>>;

  // the survivor that a failed undo found, and the error that a step threw, which only this process
  // knows: a sleep that a restart cut has neither
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;
  readonly findFailure: (operationId: string) => Error | undefined;

  // The imp of a live sleep holds its admission and its cgroup, so the undo of the pause resumes the
  // VM without asking admission again. A sleep that a restart cut has neither, and its undo asks.
  readonly markLive: (impId: string, cgroup: ImpCgroup | null) => void;
  readonly forgetLive: (impId: string) => void;
  readonly removeRecords: (operationId: string) => void;
}

const OomRecordSchema = z.object({ oomKills: z.number() });

// Each step states what a restart does to it. The memory files are the sleep's own until the commit
// moves them in place, and the commit's transaction ends the sleep by marking the imp asleep, so no
// restart leaves an imp that sleeps with no memory, or whose memory a guest could still change.
export function createSleepOperation(deps: Readonly<SleepOperationDeps>): SleepOperation {
  const timers = new Map<string, ReturnType<typeof createMarks>>();
  const survivors = new Map<string, VmSurvivedError>();
  const failures = new Map<string, Error>();
  const bases = new Map<string, SnapshotType>();
  const cgroups = new Map<string, ImpCgroup | null>();
  const live = new Map<string, ImpCgroup | null>();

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

  const takeCgroup = async (
    operationId: string,
    params: SleepParams,
  ): Promise<ImpCgroup | null> => {
    if (cgroups.has(operationId)) {
      return cgroups.get(operationId) ?? null;
    }

    if (live.has(params.impId)) {
      const prepared = live.get(params.impId) ?? null;

      cgroups.set(operationId, prepared);

      return prepared;
    }

    // the limit allows what the guest held plugged before the setup writes it, so no write sizes it
    // to the base RAM of a guest that holds more
    await deps.wake.limitGuestMemory(params.impId, params.pluggedMib ?? undefined);

    const cgroup = deps.setupCgroup(toPlacement(params));

    cgroups.set(operationId, cgroup);

    return cgroup;
  };

  const readOomKillsBefore = (impId: string, record: unknown): number => {
    const kept = OomRecordSchema.safeParse(record);

    return kept.success ? kept.data.oomKills : (deps.wake.readOomKills(impId) ?? 0);
  };

  // A sleep that a restart cut and recovery undid has no caller to report a kill by the memory
  // limit, so the undo ends the imp with it. A sleep of this process reports it to its caller.
  const stopKilledImp = async (
    operationId: string,
    params: SleepParams,
    record: unknown,
  ): Promise<void> => {
    const before = OomRecordSchema.safeParse(record);
    const kills = deps.wake.readOomKills(params.impId);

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

    await deps.wake.stopOomKilledImp(params.impId, params.vmId);
  };

  const stopVm = async (operationId: string, params: SleepParams): Promise<void> => {
    const handle = buildFirecrackerHandle(params.vmId);

    try {
      await deps.steps.stop(handle, { isGraceful: false });

      // a retry that stops the VM ends the survivor that an earlier stop left, and its failure
      if (survivors.delete(operationId)) {
        failures.delete(operationId);
      }
    } catch (error) {
      const survivor = findSurvivor(error);

      survivors.set(
        operationId,
        new VmSurvivedError(
          survivor?.pid ?? 0,
          survivor?.message ?? getErrorMessage(error),
          handle.vmId,
        ),
      );

      throw error;
    }
  };

  const definition = defineOperation<SleepParams, ImpTransaction>({
    kind: SLEEP_KIND,
    parseParams: (value) => SleepParamsSchema.parse(value),
    steps: {
      // rerun: it only reads, and a VM that cannot be read is refused before anything changes
      checkMemory: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            await deps.steps.checkMemory(buildFirecrackerHandle(ctx.params.vmId));

            return {};
          }),
      },

      // Rerun: it writes only the .new files, which a rerun writes again. The step owns the limit:
      // its undo record comes before the lift, so a failure at any point gives the limit back to a
      // guest that still runs.
      copyMemoryBase: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;
            const timer = readTimer(ctx.operationId);

            // the count before the sleep, which a rerun keeps from the first run
            const oomKills = readOomKillsBefore(params.impId, ctx.undoRecord);

            await ctx.writeUndo({ oomKills });

            const cgroup = await takeCgroup(ctx.operationId, params);

            cgroup?.liftLimit();

            const base = await deps.steps.copyMemoryBase(
              buildFirecrackerHandle(params.vmId),
              params.target,
            );

            bases.set(ctx.operationId, base.snapshotType);
            snapshotTypeFile.write(params.target, base.snapshotType);

            if (Object.keys(base.timings).length > 0) {
              timer.addMarks(base.timings);
            }

            return {};
          }),
        undo: async (ctx) => {
          const phase = await deps.steps.inspect(buildFirecrackerHandle(ctx.params.vmId));

          if (phase === 'gone') {
            await stopKilledImp(ctx.operationId, ctx.params, ctx.undoRecord);

            return;
          }

          const cgroup = await takeCgroup(ctx.operationId, ctx.params);

          cgroup?.applyLimit();
        },
      },

      // Rerun: a pause that landed leaves the VM paused. The undo record comes first, because a
      // pause that times out may still land.
      pause: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const handle = buildFirecrackerHandle(ctx.params.vmId);
            const isRerun = ctx.undoRecord !== null;

            await ctx.writeUndo({});

            const phase = isRerun ? await deps.steps.inspect(handle) : 'running';

            if (phase !== 'paused') {
              await deps.steps.pause(handle);
            }

            readTimer(ctx.operationId).setMark('pause');

            return {};
          }),

        // The guest runs again once admission has its RAM. A live sleep's imp holds its admission. A
        // refusal leaves the VM paused, for the startup reconcile to resume once admission has room.
        undo: async (ctx) => {
          const params = ctx.params;
          const handle = buildFirecrackerHandle(params.vmId);

          const phase = await deps.steps.inspect(handle);

          if (phase === 'gone') {
            return;
          }

          // an imp that is not running keeps its VM paused, so no guest writes its disk
          if (!(await deps.wake.probeRunningVm(params.impId, params.vmId))) {
            return;
          }

          if (!live.has(params.impId)) {
            try {
              await deps.wake.admitImp(params.impId, { hugePages: null, maySleepImps: false });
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
            await deps.steps.resume(handle);
          } catch {
            // a VM that neither resumes nor stops is a survivor
            await stopVm(ctx.operationId, params);
          }
        },
      },

      // Fail: a restart that cuts the snapshot leaves files that nothing vouches for, and the VM
      // resumes. The undo record comes first, so the undo drops what the cut left.
      writeMemory: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await ctx.writeUndo({});

            const type = bases.get(ctx.operationId) ?? snapshotTypeFile.read(params.target);

            if (type === null) {
              throw new Error('the type of the snapshot is lost');
            }

            await deps.steps.writeMemory(buildFirecrackerHandle(params.vmId), params.target, type);

            readTimer(ctx.operationId).setMark('snapshot');

            return {};
          }),

        // a snapshot that failed late may have cleared the dirty page log, so the file that the VM
        // woke from goes too, and the next sleep takes a full snapshot
        undo: (ctx) => {
          dropFiles(ctx.params);
          rmSync(deps.findVmPaths(ctx.params.impId).memFile, { force: true });

          return Promise.resolve();
        },
      },

      // Rerun: a stop of a gone VM does nothing. Its undo record comes first, so a stop that fails
      // halfway is undone by stopping again: the teardown has begun, so the guest never resumes,
      // and a VM that will not stop is a survivor with the pause still on it.
      stop: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            await ctx.writeUndo({});

            await stopVm(ctx.operationId, ctx.params);

            readTimer(ctx.operationId).setMark('kill');

            return {};
          }),
        undo: (ctx) => stopVm(ctx.operationId, ctx.params),
      },

      // Rerun: it moves the .new files in place and finds them moved on a rerun. The meta lands
      // before the row that vouches for it.
      commitMemory: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;
            const timer = readTimer(ctx.operationId);

            const committed = await deps.steps.commitMemory(
              buildFirecrackerHandle(params.vmId),
              params.target,
            );

            timer.addMarks(committed);
            snapshotTypeFile.remove(params.target);

            const commit = params.commit;

            if (commit === null) {
              return {};
            }

            writeSnapshotMeta(
              params.target,
              SnapshotMetaSchema.parse({ ...commit.meta, createdAt: Date.now() }),
            );

            const marks = { ...timer.marks };
            const memFileMib = readDiskMib(params.target.memFile);

            return {
              write: async (trx) => {
                const changed = await writeImpStateChange(trx, {
                  id: params.impId,
                  at: deps.now(),
                  change: {
                    reason: 'slept',
                    detail: {
                      trigger: commit.trigger,
                      durationMs: sumMarks(marks),
                      prepareMs: commit.prepareMs,
                      steps: marks,
                      memFileMib,
                    },
                    state: 'sleeping',
                    vmId: null,
                    sleptAt: new Date(),
                  },
                  expected: { state: 'running', vmId: params.vmId },
                });

                if (changed === null) {
                  throw new Error(`imp ${params.impId} changed while its sleep ran`);
                }
              },
            };
          }),
      },

      // Rerun: a group that is gone is left alone. It follows the commit, so a restart that cuts
      // the sleep between the two finishes the removal, and the record of a dead group never
      // outlives a sleeping imp.
      removeGroup: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await deps.removeGroup(buildFirecrackerHandle(ctx.params.vmId));

          return {};
        },
      },
    },
  });

  return {
    definition,
    readTimings: (operationId) => ({ ...timers.get(operationId)?.marks }),
    findSurvivor: (operationId) => survivors.get(operationId),
    findFailure: (operationId) => failures.get(operationId),
    markLive: (impId, cgroup) => {
      live.set(impId, cgroup);
    },
    forgetLive: (impId) => {
      live.delete(impId);
    },
    removeRecords: (operationId) => {
      timers.delete(operationId);
      survivors.delete(operationId);
      failures.delete(operationId);
      bases.delete(operationId);
      cgroups.delete(operationId);
    },
  };
}

function toPlacement(params: SleepParams): VmPlacement {
  return {
    impId: params.impId,
    slot: params.slot,
    cpu: params.cpu,
    memoryMib: params.memoryMib,
    jailUid: params.jailUid,
  };
}

function dropFiles(params: SleepParams): void {
  const target = params.target;

  for (const file of [`${target.vmstate}.new`, `${target.memFile}.new`]) {
    rmSync(file, { force: true });
  }

  snapshotTypeFile.remove(target);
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
