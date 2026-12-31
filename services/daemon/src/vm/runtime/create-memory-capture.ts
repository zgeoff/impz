import { statSync } from 'node:fs';
import type { JsonValue } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createMarks } from '../../platform/process/create-marks';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { MemoryBase } from '../backends/firecracker/types';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { SnapshotMetaSchema } from '../sleep/snapshot-meta';
import { buildStagedArtifactId } from '../storage/artifacts/build-staged-artifact-id';
import { buildSnapshotPaths } from '../storage/build-imp-paths';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import { buildSleepStageKey } from '../storage/build-sleep-stage-key';
import type { StorageBackend } from '../storage/storage-backend';
import type { ImpVmPaths } from '../storage/vm-paths';
import { baseLostFile } from './base-lost-file';
import type { Group } from './create-group-finder';
import { findSurvivor } from './find-survivor';
import { MemoryCaptureParamsSchema } from './memory-capture-params';
import type { MemoryCaptureParams } from './memory-capture-params';
import { readBaseLost } from './read-base-lost';
import type { WakeDependencies } from './types';
import type { VmPlacement } from './vm-runtime';
import type { VmSteps } from './vm-steps';

interface MemoryCaptureDeps {
  readonly steps: VmSteps;
  readonly isStopped: (vmID: string) => boolean;
  readonly removeStoppedSource: (params: MemoryCaptureParams) => Promise<void>;
  readonly storage: Pick<
    StorageBackend,
    'openStage' | 'openPart' | 'removeArtifact' | 'renameArtifact' | 'cloneMemory'
  >;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly now: () => number;
  readonly wake: WakeDependencies;
  readonly setupCgroup: (placement: VmPlacement, vmID: string) => ImpCgroup | null;
  readonly requireGroup: (handle: VmHandle) => Group;

  // the snapshot's vsock reset ends the guest's side of every connection, and the host's side
  // would stay open for ever
  readonly closeAgentStreams: (vmId: string) => void;
}

// the stored work that takes the memory, and what it stored for that
interface MemoryWork {
  readonly operationID: string;
  readonly memory: unknown;
}

interface MemoryWrite extends MemoryWork {
  readonly writeUndo: (record: JsonValue) => Promise<void>;

  // copies the disk, while the guest is paused
  readonly copyDisk: () => Promise<void>;
}

interface MemoryUndo extends MemoryWork {
  readonly undoRecord: unknown;
}

interface MemoryFiles {
  readonly id: string;
  readonly parts: readonly string[];
  readonly meta: JsonValue;
  readonly sizeBytes: number;
}

export interface MemoryCapture {
  // Writes the guest's memory, and has the disk copied while the guest is paused. The guest runs
  // again when it returns; a failure leaves the guest for `undo`.
  readonly write: (work: MemoryWrite) => Promise<void>;

  // Leaves the guest as it was: it runs, or its VM has ended. Throws while neither is so.
  readonly undo: (work: MemoryUndo) => Promise<void>;

  // Puts the files in their place, before a row names them. Safe to repeat.
  readonly finish: (work: MemoryWork) => Promise<MemoryFiles>;
  readonly discard: (work: MemoryWork) => Promise<void>;

  // runs a capture of a guest that this process holds, and throws the VM that survived it
  readonly runLive: <T>(
    handle: VmHandle,
    placement: VmPlacement,
    run: () => Promise<T>,
  ) => Promise<T>;
}

// a guest that `runLive` holds, whose undo resumes it without asking for admission again
interface LiveGuest {
  readonly cgroup: ImpCgroup | null;
  readonly timer: ReturnType<typeof createMarks>;

  // from the call on, a snapshot may have reset the vsock
  hasSnapshotBegun: boolean;

  // the VM that would neither resume nor stop
  survivor: VmSurvivedError | null;
}

// Without `oomKills` the write never touched the guest. A pause that times out may still land, so
// `isPaused` is stored before it.
const UndoRecordSchema = z.object({
  oomKills: z.number().optional(),
  isPaused: z.boolean().default(false),
});

const PARTS = ['vmstate', 'mem'] as const;

export function createMemoryCapture(deps: Readonly<MemoryCaptureDeps>): MemoryCapture {
  const live = new Map<string, LiveGuest>();

  const takeCgroup = async (params: MemoryCaptureParams): Promise<ImpCgroup | null> => {
    const held = live.get(params.impId);

    if (held !== undefined) {
      return held.cgroup;
    }

    await deps.wake.limitGuestMemory(params.impId, params.vmId, params.pluggedMib ?? undefined);

    return deps.setupCgroup(toPlacement(params), params.vmId);
  };

  const resumeGuest = async (
    params: MemoryCaptureParams,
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
  const stopVm = async (params: MemoryCaptureParams): Promise<void> => {
    const handle = buildFirecrackerHandle(params.vmId);
    const held = live.get(params.impId);

    try {
      await deps.steps.stop(handle, { isGraceful: false, keepOutcome: true });

      // a retry that stops the VM ends the survivor that an earlier stop left
      if (held !== undefined) {
        held.survivor = null;
      }
    } catch (error) {
      const survivor = findSurvivor(error);

      if (held !== undefined) {
        held.survivor = new VmSurvivedError(
          survivor?.pid ?? 0,
          survivor?.message ?? getErrorMessage(error),
          handle.vmId,
        );
      }

      throw error;
    }
  };

  const endPause = async (params: MemoryCaptureParams): Promise<void> => {
    const outcome = await resumeGuest(params);

    if (outcome === 'paused') {
      throw new Error('the captured guest is still paused');
    }

    if (outcome === 'failed' || outcome === 'gone') {
      await stopVm(params);
    }
  };

  // a capture that a restart cut has no caller to report a kill by the memory limit
  const stopKilledGuest = async (
    operationID: string,
    params: MemoryCaptureParams,
    oomKillsBefore: number,
  ): Promise<void> => {
    const kills = deps.wake.readOomKills(params.impId);

    if (live.has(params.impId) || kills === null || kills <= oomKillsBefore) {
      return;
    }

    getImpdLogger('imps')
      .with({ imp: params.impId, operation: operationID })
      .warning('its memory limit killed the VM during a capture that a restart cut');

    await deps.wake.stopOomKilledImp(params.impId, params.vmId);
  };

  const copyMemoryBase = async (
    params: MemoryCaptureParams,
    target: SnapshotPaths,
    stageKey: string,
  ): Promise<MemoryBase> => {
    const handle = buildFirecrackerHandle(params.vmId);
    const base = params.base;

    // a snapshot that failed late may have cleared the dirty page log, so the memory that the guest
    // woke from is no base, and this snapshot is a full one
    const isBaseLost = await readBaseLost(
      deps.steps,
      handle,
      deps.findVmPaths(params.impId).snapshotDir,
      base,
    );

    const cloneBase =
      base === null || isBaseLost
        ? null
        : () => deps.storage.cloneMemory(base.storageKey, stageKey);

    return deps.steps.copyMemoryBase(handle, target, cloneBase);
  };

  // A snapshot of a guest that tracks dirty pages clears the log of its next diff, so the marker
  // goes before it and nothing here removes it. A guest on 2 MiB pages tracks none, and gets none.
  const writeBaseLost = async (params: MemoryCaptureParams): Promise<void> => {
    if (params.base === null) {
      return;
    }

    const isTracking = await deps.steps.readDirtyTracking(buildFirecrackerHandle(params.vmId));

    if (isTracking) {
      baseLostFile.write(deps.findVmPaths(params.impId).snapshotDir, params.base.artifactId);
    }
  };

  return {
    write: async (work) => {
      const params = MemoryCaptureParamsSchema.parse(work.memory);
      const handle = buildFirecrackerHandle(params.vmId);
      const held = live.get(params.impId);

      invariant(held !== undefined, `nothing holds the guest of imp ${params.impId}`);

      const timer = held.timer;

      await deps.steps.checkMemory(handle);

      const oomKills = deps.wake.readOomKills(params.impId) ?? 0;

      // before the lift, so a failure at any point gives the limit back to a guest that still runs
      await work.writeUndo({ oomKills });

      held.cgroup?.liftLimit();
      held.cgroup?.liftMemoryLimit();
      const stageKey = buildSleepStageKey(params.impId, work.operationID);

      const stage = await deps.storage.openStage(stageKey);

      const target = buildSnapshotPaths(stage);

      const base = await copyMemoryBase(params, target, stageKey);

      // before the pause, so a refusal leaves the guest running
      if (base.snapshotType === 'Full') {
        await deps.wake.commitSnapshotPool(params.impId, params.vmId);
      }

      if (Object.keys(base.timings).length > 0) {
        timer.addMarks(base.timings);
      }

      await work.writeUndo({ oomKills, isPaused: true });
      await deps.steps.pause(handle);

      timer.setMark('pause');

      await writeBaseLost(params);

      held.hasSnapshotBegun = true;

      await deps.steps.writeMemory(handle, target, base.snapshotType);

      timer.setMark('snapshot');

      // after the snapshot and before the resume, so the disk and the memory agree
      await work.copyDisk();

      timer.setMark('disk');

      const outcome = await resumeGuest(params);

      if (outcome !== 'resumed') {
        throw new Error(`imp ${params.impId} did not resume after its memory was written`);
      }

      held.cgroup?.applyLimit();
      timer.setMark('resume');

      // after the resume, so a slow flush never holds the guest paused
      const flushed = await deps.steps.finishMemory(handle, target);

      timer.addMarks(flushed);
    },
    undo: async (work) => {
      const params = MemoryCaptureParamsSchema.parse(work.memory);
      const record = UndoRecordSchema.safeParse(work.undoRecord).data;

      if (record?.oomKills === undefined) {
        return;
      }

      if (record.isPaused) {
        await endPause(params);
      }

      const phase = await deps.steps.inspect(buildFirecrackerHandle(params.vmId));

      if (phase !== 'gone') {
        const cgroup = await takeCgroup(params);

        cgroup?.applyLimit();

        return;
      }

      await stopKilledGuest(work.operationID, params, record.oomKills);

      await deps.wake.writeVmEnd({
        impID: params.impId,
        vmID: params.vmId,
        kind: 'capture',
        how: deps.isStopped(params.vmId) ? 'stopped' : 'lost',
        recovered: !live.has(params.impId),
      });

      await deps.removeStoppedSource(params);
    },
    finish: async (work) => {
      const params = MemoryCaptureParamsSchema.parse(work.memory);
      const id = buildStagedArtifactId('sleep', work.operationID);

      await deps.storage.renameArtifact(buildSleepStageKey(params.impId, work.operationID), id);

      const files = await Promise.all(PARTS.map((part) => deps.storage.openPart(id, part)));

      const steps = { ...live.get(params.impId)?.timer.marks };

      const meta = {
        ...params.meta,
        createdAt: deps.now(),
        written: { trigger: params.trigger, steps },
      };

      SnapshotMetaSchema.parse(meta);

      return {
        id,
        parts: PARTS,
        meta,
        sizeBytes: files.reduce((total, file) => total + statSync(file).blocks * 512, 0),
      };
    },
    discard: async (work) => {
      const params = MemoryCaptureParamsSchema.parse(work.memory);

      await deps.storage.removeArtifact(buildSleepStageKey(params.impId, work.operationID));
      await deps.storage.removeArtifact(buildStagedArtifactId('sleep', work.operationID));
    },
    runLive: async (handle, placement, run) => {
      const group = deps.requireGroup(handle);

      if (group.pid === null) {
        throw new Error(`VM ${handle.vmId} has no firecracker process`);
      }

      const held: LiveGuest = {
        cgroup: deps.setupCgroup(placement, handle.vmId),
        timer: createMarks(),
        hasSnapshotBegun: false,
        survivor: null,
      };

      live.set(placement.impId, held);

      try {
        return await run();
      } catch (error) {
        // whichever way the capture ended, a VM that would not stop keeps its imp's disk
        throw held.survivor ?? error;
      } finally {
        live.delete(placement.impId);

        // the reset comes whether or not the capture went on, and the guest runs on after both
        if (held.hasSnapshotBegun) {
          deps.closeAgentStreams(handle.vmId);
        }
      }
    },
  };
}

function toPlacement(params: MemoryCaptureParams): VmPlacement {
  return {
    impId: params.impId,
    slot: params.slot,
    cpu: params.cpu,
    memoryMib: params.memoryMib,
    jailUid: params.jailUid,
  };
}
