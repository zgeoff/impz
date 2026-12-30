import { existsSync, statSync } from 'node:fs';
import { defineOperation } from '@impz/durable';
import type { OperationDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import { writeImpFact } from '../../core/state/write-imp-fact';
import { removeMemoryForkPending } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import { createMarks } from '../backends/firecracker/setup-vm';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { buildSleepTag } from '../sleep/build-sleep-tag';
import { SnapshotMetaSchema } from '../sleep/snapshot-meta';
import type { ArtifactService } from '../storage/artifacts/types';
import { buildSnapshotPaths } from '../storage/build-imp-paths';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import { buildSleepStageKey } from '../storage/build-sleep-stage-key';
import type { StorageBackend } from '../storage/storage-backend';
import type { ImpVmPaths } from '../storage/vm-paths';
import { baseLostFile } from './base-lost-file';
import { findSurvivor } from './find-survivor';
import { FORK_KIND, ForkParamsSchema } from './fork-params';
import type { ForkParams } from './fork-params';
import { readBaseLost } from './read-base-lost';
import { snapshotTypeFile } from './snapshot-type-file';
import type { WakeDependencies } from './types';
import type { VmPlacement } from './vm-runtime';
import type { VmSteps } from './vm-steps';

export interface ForkOperationDeps {
  readonly steps: VmSteps;
  readonly isStopped: (vmID: string) => boolean;
  readonly removeStoppedSource: (params: ForkParams) => Promise<void>;
  readonly storage: Pick<
    StorageBackend,
    'openStage' | 'openPart' | 'removeArtifact' | 'cloneMemory' | 'createImpDisk' | 'removeImpDisk'
  >;
  readonly artifacts: Pick<ArtifactService, 'commitStaged'>;
  readonly findVmPaths: (impId: string) => ImpVmPaths;

  // gives the fork the source's `vm.json`, with no boot reason, so the fork's first sleep reads the
  // identity of the guest that its memory holds
  readonly copyIdentity: (sourceId: string, forkId: string) => void;
  readonly now: () => number;
  readonly wake: WakeDependencies;
  readonly setupCgroup: (placement: VmPlacement, vmID: string) => ImpCgroup | null;
}

interface ForkOperation {
  readonly definition: OperationDefinition<ForkParams, ImpTransaction>;
  readonly readTimings: (operationId: string) => Readonly<Record<string, number>>;

  // the error that a step threw, which only this process knows
  readonly findFailure: (operationId: string) => Error | undefined;

  // the VM that would not resume and would not stop, whichever way the operation ended
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;

  // whether this process called the snapshot of the fork, which resets the vsock of its source
  readonly hasSnapshotBegun: (operationId: string) => boolean;

  // the source of a live fork holds its admission and its cgroup, so the undo of the pause resumes
  // the VM without asking admission again
  readonly markLive: (impId: string, cgroup: ImpCgroup | null) => void;
  readonly forgetLive: (impId: string) => void;
  readonly removeRecords: (operationId: string) => void;
}

const OomRecordSchema = z.object({ oomKills: z.number() });

// Each step states what a restart does to it. The memory stays staged until the commit makes it the
// fork's `sleep` artifact in the transaction that marks the fork asleep, so no restart leaves a
// fork with a row and no memory.
export function createForkOperation(deps: Readonly<ForkOperationDeps>): ForkOperation {
  const timers = new Map<string, ReturnType<typeof createMarks>>();
  const failures = new Map<string, Error>();
  const survivors = new Map<string, VmSurvivedError>();
  const snapshotsBegun = new Set<string>();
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

  const takeCgroup = async (operationId: string, params: ForkParams): Promise<ImpCgroup | null> => {
    if (cgroups.has(operationId)) {
      return cgroups.get(operationId) ?? null;
    }

    const prepared = live.get(params.impId);

    if (prepared !== undefined) {
      cgroups.set(operationId, prepared);

      return prepared;
    }

    await deps.wake.limitGuestMemory(params.impId, params.vmId, params.pluggedMib ?? undefined);

    const cgroup = deps.setupCgroup(toPlacement(params), params.vmId);

    cgroups.set(operationId, cgroup);

    return cgroup;
  };

  const readOomKillsBefore = (impId: string, record: unknown): number => {
    const kept = OomRecordSchema.safeParse(record);

    return kept.success ? kept.data.oomKills : (deps.wake.readOomKills(impId) ?? 0);
  };

  // a fork that a restart cut has no caller to report a kill by the memory limit
  const stopKilledSource = async (
    operationId: string,
    params: ForkParams,
    record: unknown,
  ): Promise<void> => {
    const before = OomRecordSchema.safeParse(record);
    const kills = deps.wake.readOomKills(params.impId);

    if (
      live.has(params.impId) ||
      !before.success ||
      kills === null ||
      kills <= before.data.oomKills
    ) {
      return;
    }

    getImpdLogger('imps')
      .with({ imp: params.impId, operation: operationId })
      .warning('its memory limit killed the VM during a fork that a restart cut');

    await deps.wake.stopOomKilledImp(params.impId, params.vmId);
  };

  const openTarget = async (operationId: string, params: ForkParams): Promise<SnapshotPaths> => {
    const stage = await deps.storage.openStage(buildStageKey(operationId, params));

    return buildSnapshotPaths(stage);
  };

  const resumeSource = async (
    params: ForkParams,
  ): Promise<'resumed' | 'paused' | 'failed' | 'gone'> => {
    const handle = buildFirecrackerHandle(params.vmId);

    const phase = await deps.steps.inspect(handle);

    if (phase === 'gone') {
      return 'gone';
    }

    if (!(await deps.wake.probeRunningVm(params.impId, params.vmId))) {
      return 'failed';
    }

    if (phase === 'running') {
      return 'resumed';
    }

    if (!live.has(params.impId)) {
      try {
        await deps.wake.admitImp(params.impId, {
          handle,
          hugePages: deps.wake.readHugePages(params.impId),
        });
      } catch (error) {
        getImpdLogger('imps')
          .with({ imp: params.impId })
          .warning('could not admit its paused VM: {error}; it stays paused', {
            error: getErrorMessage(error),
          });

        return 'paused';
      }
    }

    try {
      await deps.steps.resume(handle);
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: params.impId })
        .warning('could not resume its paused VM: {error}', { error: getErrorMessage(error) });

      return 'failed';
    }

    return 'resumed';
  };

  // a VM that neither resumes nor stops is a survivor, and its imp's row names it
  const stopVm = async (operationId: string, params: ForkParams): Promise<void> => {
    const handle = buildFirecrackerHandle(params.vmId);

    try {
      await deps.steps.stop(handle, { isGraceful: false, keepOutcome: true });

      // a retry that stops the VM ends the survivor that an earlier stop left
      survivors.delete(operationId);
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

  const definition = defineOperation<ForkParams, ImpTransaction>({
    kind: FORK_KIND,
    parseParams: (value) => ForkParamsSchema.parse(value),
    steps: {
      // rerun: it only reads
      checkMemory: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            await deps.steps.checkMemory(buildFirecrackerHandle(ctx.params.vmId));

            return {};
          }),
      },

      // Rerun: it writes only the staging folder, which a rerun writes again. The step owns the
      // limit: its undo record comes before the lift, so a failure at any point gives the limit
      // back to a guest that still runs.
      copyMemoryBase: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;
            const oomKills = readOomKillsBefore(params.impId, ctx.undoRecord);

            await ctx.writeUndo({ oomKills });

            const cgroup = await takeCgroup(ctx.operationId, params);

            cgroup?.liftLimit();
            cgroup?.liftMemoryLimit();

            const target = await openTarget(ctx.operationId, params);

            const memory = params.base;

            // a snapshot that failed late may have cleared the dirty page log, so the memory that
            // the source woke from is no base, and a fork of the source takes a full snapshot
            const isBaseLost = await readBaseLost(
              deps.steps,
              buildFirecrackerHandle(params.vmId),
              deps.findVmPaths(params.impId).snapshotDir,
              memory,
            );

            const cloneBase =
              memory === null || isBaseLost
                ? null
                : () =>
                    deps.storage.cloneMemory(
                      memory.storageKey,
                      buildStageKey(ctx.operationId, params),
                    );

            const base = await deps.steps.copyMemoryBase(
              buildFirecrackerHandle(params.vmId),
              target,
              cloneBase,
            );

            // before the pause, so a refusal leaves the source running
            if (base.snapshotType === 'Full') {
              await deps.wake.commitSnapshotPool(params.impId, params.vmId);
            }

            snapshotTypeFile.write(target, base.snapshotType);

            if (Object.keys(base.timings).length > 0) {
              readTimer(ctx.operationId).addMarks(base.timings);
            }

            return {};
          }),
        undo: async (ctx) => {
          await deps.storage.removeArtifact(buildStageKey(ctx.operationId, ctx.params));

          const phase = await deps.steps.inspect(buildFirecrackerHandle(ctx.params.vmId));

          if (phase === 'gone') {
            await stopKilledSource(ctx.operationId, ctx.params, ctx.undoRecord);

            await deps.wake.writeVmEnd({
              impID: ctx.params.impId,
              vmID: ctx.params.vmId,
              kind: 'fork',
              how: deps.isStopped(ctx.params.vmId) ? 'stopped' : 'lost',
              recovered: !live.has(ctx.params.impId),
            });

            await deps.removeStoppedSource(ctx.params);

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
        undo: async (ctx) => {
          const outcome = await resumeSource(ctx.params);

          if (outcome === 'paused') {
            throw new Error('the fork source is still paused');
          }

          if (outcome === 'failed' || outcome === 'gone') {
            await stopVm(ctx.operationId, ctx.params);
          }
        },
      },

      // Fail: a restart that cuts the snapshot leaves unvouched files. A snapshot of a source that
      // tracks dirty pages clears the log of its next diff, so the marker goes before it and the
      // undo never removes it. A source on 2 MiB pages tracks none, so it gets no marker.
      writeMemory: {
        onRestart: 'fail',
        start: async (ctx) => {
          const params = ctx.params;
          const handle = buildFirecrackerHandle(params.vmId);

          if (params.base === null) {
            return;
          }

          const isTracking = await deps.steps.readDirtyTracking(handle);

          if (isTracking) {
            baseLostFile.write(deps.findVmPaths(params.impId).snapshotDir, params.base.artifactId);
          }
        },
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await ctx.writeUndo({});

            const target = await openTarget(ctx.operationId, params);

            const type = snapshotTypeFile.read(target);

            if (type === null) {
              throw new Error('the type of the snapshot is lost');
            }

            // from the call on, the snapshot may have reset the vsock
            snapshotsBegun.add(ctx.operationId);

            await deps.steps.writeMemory(buildFirecrackerHandle(params.vmId), target, type);

            readTimer(ctx.operationId).setMark('snapshot');

            return {};
          }),
        undo: async (ctx) => {
          await deps.storage.removeArtifact(buildStageKey(ctx.operationId, ctx.params));
        },
      },

      // Fail: a clone that a restart cut is partial. The disk is cloned while the source is paused
      // and after its snapshot, so the disk and the memory agree.
      cloneDisk: {
        onRestart: 'fail',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            await ctx.writeUndo({});

            await deps.storage.createImpDisk(ctx.params.forkId, {
              kind: 'imp',
              impId: ctx.params.impId,
            });

            readTimer(ctx.operationId).setMark('disk');

            return {};
          }),
        undo: async (ctx) => {
          await deps.storage.removeImpDisk(ctx.params.forkId, []);
        },
      },

      // Rerun: a resume of a VM that runs does nothing. The source runs again before the commit, so
      // a slow commit never holds it paused.
      resume: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;

            await ctx.writeUndo({});

            if ((await resumeSource(params)) !== 'resumed') {
              throw new Error(`the source of imp ${params.forkId} did not resume`);
            }

            const cgroup = await takeCgroup(ctx.operationId, params);

            cgroup?.applyLimit();
            readTimer(ctx.operationId).setMark('resume');

            return {};
          }),
      },

      // Rerun: it makes the staged files the fork's sleep artifact, and a rerun finds that
      // artifact. The artifact lands before the row that marks the fork asleep.
      commit: {
        onRestart: 'rerun',
        run: (ctx) =>
          keepFailure(ctx.operationId, async () => {
            const params = ctx.params;
            const timer = readTimer(ctx.operationId);

            const stagedMem = await deps.storage.openPart(
              buildStageKey(ctx.operationId, params),
              'mem',
            );

            // a rerun after the staged folder became the artifact finds the folder gone, and the
            // flush behind it done
            if (existsSync(stagedMem)) {
              const target = await openTarget(ctx.operationId, params);

              const finished = await deps.steps.finishMemory(
                buildFirecrackerHandle(params.vmId),
                target,
                params.forkJailUid ?? undefined,
              );

              timer.addMarks(finished);
              snapshotTypeFile.remove(target);
            }

            deps.copyIdentity(params.impId, params.forkId);

            const meta = {
              ...params.meta,
              createdAt: deps.now(),
              fork: { machineId: params.machineId, sourceDiskPath: params.sourceDiskPath },
            };

            SnapshotMetaSchema.parse(meta);

            const artifact = await deps.artifacts.commitStaged({
              kind: 'sleep',
              origin: { impId: params.impId },
              operationId: ctx.operationId,
              stageKey: buildStageKey(ctx.operationId, params),
              parts: ['vmstate', 'mem'],
              meta,
              tag: buildSleepTag(params.forkId),
            });

            const committedMem = await deps.storage.openPart(artifact.storageKey, 'mem');

            const memFileMib = readDiskMib(committedMem);
            const marks = { ...timer.marks };

            return {
              write: async (trx) => {
                const changed = await writeImpFact(trx, {
                  id: params.forkId,
                  at: deps.now(),
                  fact: {
                    kind: 'sleeping',
                    vmID: null,
                    detail: {
                      trigger: params.trigger,
                      durationMs: sumMarks(marks),
                      prepareMs: 0,
                      steps: marks,
                      memFileMib,
                    },
                    sleptAt: new Date(deps.now()),
                  },
                });

                if (changed === null) {
                  throw new Error(`imp ${params.forkId} changed while its memory was forked`);
                }

                await removeMemoryForkPending(trx, params.forkId);
              },
            };
          }),
      },
    },
  });

  return {
    definition,
    readTimings: (operationId) => ({ ...timers.get(operationId)?.marks }),
    findFailure: (operationId) => failures.get(operationId),
    findSurvivor: (operationId) => survivors.get(operationId),
    hasSnapshotBegun: (operationId) => snapshotsBegun.has(operationId),
    markLive: (impId, cgroup) => {
      live.set(impId, cgroup);
    },
    forgetLive: (impId) => {
      live.delete(impId);
    },
    removeRecords: (operationId) => {
      timers.delete(operationId);
      failures.delete(operationId);
      survivors.delete(operationId);
      snapshotsBegun.delete(operationId);
      cgroups.delete(operationId);
    },
  };
}

function toPlacement(params: ForkParams): VmPlacement {
  return {
    impId: params.impId,
    slot: params.slot,
    cpu: params.cpu,
    memoryMib: params.memoryMib,
    jailUid: params.jailUid,
  };
}

function buildStageKey(operationId: string, params: ForkParams): string {
  return buildSleepStageKey(params.impId, operationId);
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
