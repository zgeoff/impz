import { statSync } from 'node:fs';
import type { JsonValue } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createMarks } from '../../platform/process/create-marks';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { SnapshotMetaSchema } from '../../vm/sleep/snapshot-meta';
import { buildSnapshotPaths } from '../../vm/storage/build-imp-paths';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import { buildStagedArtifactId } from '../../vm/storage/build-staged-artifact-id';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { VmPlacement } from '../drivers/vm/types';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';
import type { VmHandle } from '../drivers/vm/vm-handle';
import { VmSurvivedError } from '../drivers/vm/vm-survived-error';
import type { SleepVMs, WakeDependencies } from '../life/vms/types';
import { MemoryCaptureParamsSchema } from './memory-capture-params';
import type { MemoryCaptureParams } from './memory-capture-params';

interface MemoryCaptureDeps {
  // the calls on the VM, whose runtime is built after the capture
  readonly findVMs: () => SleepVMs;

  // what the steps ask of the imp service, which is built after the VM runtime
  readonly findCalls: () => Pick<
    WakeDependencies,
    | 'admitImp'
    | 'commitSnapshotPool'
    | 'probeRunningVm'
    | 'readHugePages'
    | 'readOomKills'
    | 'stopOomKilledImp'
    | 'writeVmEnd'
  >;

  // the staging folder of the memory
  readonly storage: Pick<
    StorageBackend,
    'openStage' | 'openPart' | 'removeArtifact' | 'renameArtifact' | 'cloneMemory'
  >;
  readonly now: () => number;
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

// Takes a running guest's memory with its disk. It settles a cut capture on every host, whether or
// not the host starts new ones.
export function createMemoryCapture(deps: Readonly<MemoryCaptureDeps>): MemoryCapture {
  const live = new Map<string, LiveGuest>();

  const resumeGuest = async (
    params: MemoryCaptureParams,
  ): Promise<'resumed' | 'paused' | 'failed' | 'gone'> => {
    const vms = deps.findVMs();
    const calls = deps.findCalls();

    const phase = await vms.inspect(params.vmId);

    if (phase === 'gone') {
      return 'gone';
    }

    if (!(await calls.probeRunningVm(params.impId, params.vmId))) {
      return 'failed';
    }

    if (phase === 'running') {
      return 'resumed';
    }

    if (!live.has(params.impId)) {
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

        return 'paused';
      }
    }

    try {
      await vms.resume(params.vmId);
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: params.impId })
        .warning('could not resume its paused VM: {error}', { error: getErrorMessage(error) });

      return 'failed';
    }

    return 'resumed';
  };

  // a VM that neither resumes nor stops is a survivor, and its imp's row names it
  const stopVM = async (params: MemoryCaptureParams): Promise<void> => {
    const held = live.get(params.impId);

    try {
      await deps.findVMs().stop(params.vmId);

      // a retry that stops the VM ends the survivor that an earlier stop left
      if (held !== undefined) {
        held.survivor = null;
      }
    } catch (error) {
      if (held !== undefined && error instanceof VmSurvivedError) {
        held.survivor = error;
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
      await stopVM(params);
    }
  };

  // a capture that a restart cut has no caller to report a kill by the memory limit
  const stopKilledGuest = async (
    operationID: string,
    params: MemoryCaptureParams,
    oomKillsBefore: number,
  ): Promise<void> => {
    const calls = deps.findCalls();
    const kills = calls.readOomKills(params.impId);

    if (live.has(params.impId) || kills === null || kills <= oomKillsBefore) {
      return;
    }

    getImpdLogger('imps')
      .with({ imp: params.impId, operation: operationID })
      .warning('its memory limit killed the VM during a capture that a restart cut');

    await calls.stopOomKilledImp(params.impId, params.vmId);
  };

  return {
    write: async (work) => {
      const params = MemoryCaptureParamsSchema.parse(work.memory);
      const held = live.get(params.impId);

      invariant(held !== undefined, `nothing holds the guest of imp ${params.impId}`);

      const vms = deps.findVMs();
      const calls = deps.findCalls();
      const timer = held.timer;

      await vms.checkMemory(params.vmId);

      const oomKills = calls.readOomKills(params.impId) ?? 0;

      // before the lift, so a failure at any point gives the limit back to a guest that still runs
      await work.writeUndo({ oomKills });
      await vms.liftLimits(params, true);

      const stageKey = buildSleepStageKey(params.impId, work.operationID);

      const stage = await deps.storage.openStage(stageKey);

      const target = buildSnapshotPaths(stage);
      const memory = params.base;

      const wokenFrom = memory && {
        artifactId: memory.artifactId,
        clone: () => deps.storage.cloneMemory(memory.storageKey, stageKey),
      };

      const base = await vms.copyMemoryBase(params, target, wokenFrom);

      // before the pause, so a refusal leaves the guest running
      if (base.snapshotType === 'Full') {
        await calls.commitSnapshotPool(params.impId, params.vmId);
      }

      if (Object.keys(base.timings).length > 0) {
        timer.addMarks(base.timings);
      }

      await work.writeUndo({ oomKills, isPaused: true });
      await vms.pause(params.vmId);

      timer.setMark('pause');

      // A snapshot clears the log that the guest's next diff needs, and the guest runs on after it. A
      // guest on 2 MiB pages keeps no log, so its base stays good.
      if (memory !== null) {
        const isTracking = await vms.readDirtyTracking(params.vmId);

        if (isTracking) {
          vms.loseBase(params.impId, memory.artifactId);
        }
      }

      held.hasSnapshotBegun = true;

      await vms.writeMemory(params.vmId, target);

      timer.setMark('snapshot');

      // after the snapshot and before the resume, so the disk and the memory agree
      await work.copyDisk();

      timer.setMark('disk');

      const outcome = await resumeGuest(params);

      if (outcome !== 'resumed') {
        throw new Error(`imp ${params.impId} did not resume after its memory was written`);
      }

      await vms.applyLimit(params, true);

      timer.setMark('resume');

      // after the resume, so a slow flush never holds the guest paused
      const flushed = await vms.finishMemory(params.vmId, target);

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

      const vms = deps.findVMs();

      const phase = await vms.inspect(params.vmId);

      if (phase !== 'gone') {
        await vms.applyLimit(params, live.has(params.impId));

        return;
      }

      await stopKilledGuest(work.operationID, params, record.oomKills);

      await deps.findCalls().writeVmEnd({
        impID: params.impId,
        vmID: params.vmId,
        kind: 'capture',
        how: vms.probeStopped(params.vmId) ? 'stopped' : 'lost',
        recovered: !live.has(params.impId),
      });

      await vms.removeStoppedVM(params);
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
      const vms = deps.findVMs();
      const vmID = handle.vmId;
      const held: LiveGuest = { timer: createMarks(), hasSnapshotBegun: false, survivor: null };

      // throws for a VM with no process, before the capture is stored
      vms.requireProcess(vmID);
      vms.setupCgroup({ ...placement, vmId: vmID });
      live.set(placement.impId, held);

      try {
        return await run();
      } catch (error) {
        // whichever way the capture ended, a VM that would not stop keeps its imp's disk
        throw held.survivor ?? error;
      } finally {
        live.delete(placement.impId);
        vms.forgetCgroup(vmID);

        // the reset comes whether or not the capture went on, and the guest runs on after both
        if (held.hasSnapshotBegun) {
          vms.closeStreams(vmID);
        }
      }
    },
  };
}
