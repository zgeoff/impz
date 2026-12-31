import type { JsonValue } from '@impz/durable';
import invariant from 'tiny-invariant';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import type { CaptureDiskRequest, createCaptureOperation } from './create-capture-operation';

type Capture = ReturnType<typeof createCaptureOperation>['capture'];

type StoredMemory = NonNullable<Parameters<Capture>[0]['memory']>;

export interface MemoryPlan {
  // what the capture stores, to write the memory and to settle the guest after a restart
  readonly params: StoredMemory;
  readonly roomBytes: number;
}

interface MemoryWrite {
  readonly operationID: string;
  readonly memory: StoredMemory;
  readonly writeUndo: (record: JsonValue) => Promise<void>;
  readonly copyDisk: () => Promise<void>;
}

export interface HeldCaptureDeps {
  readonly capture: Capture;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T>;

  // holds the guest for the work, and writes on its imp what a failure left of it
  readonly runHeld: <T>(imp: HeldRecord, trigger: string, work: () => Promise<T>) => Promise<T>;

  // pauses the guest, writes its memory, copies the disk, and lets the guest run on
  readonly writeMemory: (work: MemoryWrite) => Promise<void>;
}

export type HeldCaptureRequest = Pick<
  CaptureDiskRequest,
  'id' | 'kind' | 'holds' | 'isHidden' | 'principal'
> & {
  // what asked for the memory, for the logs and for the events of the imps that are made with it
  readonly trigger: string;
};

// Captures the disk of a running imp and the memory that goes with it, and returns the memory's ID.
// The pause stands in for the freeze of a disk capture.
export function createHeldCapture(deps: Readonly<HeldCaptureDeps>) {
  return async (
    imp: HeldRecord,
    request: Readonly<HeldCaptureRequest>,
    plan: MemoryPlan,
  ): Promise<string> => {
    const { trigger, ...stored } = request;

    invariant(isHeldRecord(imp), 'Capture requires a live imp turn.');

    const captureHeld = () =>
      deps.capture(
        { ...stored, impID: imp.id, diskBytes: imp.diskBytes, memory: plan.params },
        async (copy, work) => {
          const disk = { sizeBytes: 0 };

          await deps.writeMemory({
            ...work,
            memory: plan.params,
            copyDisk: async () => {
              disk.sizeBytes = await copy();
            },
          });

          return { ...disk, wasPending: imp.isIdentityResetPending };
        },
      );

    // the room stays reserved until the memory is written, so a sleep or a second capture that
    // checks the disk meanwhile counts it
    const captured = await deps.withRoom(plan.roomBytes, () =>
      deps.runHeld(imp, trigger, captureHeld),
    );

    invariant(captured.memoryID !== undefined, `the capture ${request.id} saved no memory`);

    return captured.memoryID;
  };
}
