import { dirname } from 'node:path';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { sendFreeze, sendThawProof } from '../vm/agent-client/send-agent-request';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import { createCaptureOperation } from './capture/create-capture-operation';
import { createHeldCapture } from './capture/create-held-capture';
import { createPausedCapture } from './capture/create-paused-capture';
import { createSyncedDiskCapture } from './capture/create-synced-disk-capture';
import { limitStagedMemory } from './capture/limit-staged-memory';
import type { AgentDial } from './drivers/vm/types';
import type { DiskBudget } from './files/disk-budget';
import type { PausedGuests } from './life/sleep/create-paused-guests';
import type { HeldRecord } from './turns/types';
import type { CaptureDeps, Captures } from './types';
import { RECORD } from './write-imp/constants';

interface CaptureGuests {
  readonly dialImp: (imp: HeldRecord) => AgentDial;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
  readonly pausedGuests: Pick<PausedGuests, 'readPlan' | 'readDiagnosisPlan' | 'runHeld'>;
}

// Saves the disk of an imp, and its memory where the caller asks. The runner has the operation
// before the imps exist, so the calls are made from the imps once they do.
export function createCaptures(deps: Readonly<CaptureDeps>) {
  const storage = deps.storage;
  const findMemory = deps.findMemory;

  const operation = createCaptureOperation({
    db: deps.db,
    transactions: deps.transactions,
    files: deps.files,
    storage: {
      copy: storage.captureArtifactDisk,
      flush: async (key) => {
        const disk = await storage.openPart(key, 'disk');

        await writeToDiskAsync([disk, dirname(disk)]);
      },
      rename: storage.renameArtifact,
      remove: storage.removeArtifact,
    },
    findRunner: deps.findRunner,
    findMemory,
    onPublished: deps.onPublished,
    isRoomFailure,
  });

  const createCalls = (
    imps: CaptureGuests,
    budget: Pick<DiskBudget, 'requireRoom' | 'withRoom'>,
  ): Captures => {
    const freezer = deps.freezer;
    const guests = imps.pausedGuests;

    const paused = {
      capture: operation.capture,
      withRoom: budget.withRoom,
      runHeld: guests.runHeld,
    };

    const captureHeld = createHeldCapture({
      ...paused,
      writeMemory: async (work) => {
        await findMemory().write(work);
        await limitStagedMemory(storage, work);
      },
    });

    const captureDisk = createSyncedDiskCapture({
      capture: operation.capture,
      monotonicNow: () => performance.now(),
      requireRoom: () => budget.requireRoom(0),
      requireRunning: imps.requireRunningImp,
      freezer: (imp) => {
        const dial = imps.dialImp(imp);

        return {
          freeze: () => (freezer?.freeze ?? sendFreeze)(dial, 10_000),
          thaw: async () => {
            if (freezer === undefined) {
              return sendThawProof(dial);
            }

            await freezer.thaw(dial);

            return 'unknown';
          },
        };
      },
    });

    const capturePaused = createPausedCapture({
      ...paused,
      readPlan: guests.readPlan,
      writeMemory: (work) => findMemory().write(work),
    });

    return {
      captureDisk: (imp, request) => captureDisk(imp[RECORD], request),
      capturePaused: (imp, request) => capturePaused(imp[RECORD], request),
      captureDiagnosis: async (imp, request) => {
        const record = imp[RECORD];

        const plan = await guests.readDiagnosisPlan(record, request.trigger);

        return captureHeld(record, request, plan);
      },
    };
  };

  return {
    definition: operation.definition,
    abandoned: operation.abandoned,
    canUndoStage: operation.canUndoStage,
    createCalls,
  };
}
