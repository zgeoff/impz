import type { JsonValue } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { GuestLink } from '../../platform/db/slot-lease';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import type { CaptureDiskRequest, createCaptureOperation } from './create-capture-operation';

type Capture = ReturnType<typeof createCaptureOperation>['capture'];

type StoredMemory = NonNullable<Parameters<Capture>[0]['memory']>;

interface MemoryPlan {
  // what the capture stores, to write the memory and to settle the guest after a restart
  readonly params: StoredMemory;

  // the link that the guest has in its memory, which each imp that wakes with it needs
  readonly link: GuestLink;
  readonly roomBytes: number;
}

interface MemoryWrite {
  readonly operationID: string;
  readonly memory: StoredMemory;
  readonly writeUndo: (record: JsonValue) => Promise<void>;
  readonly copyDisk: () => Promise<void>;
}

interface PausedCaptureDeps {
  readonly capture: Capture;

  // refuses memory that no other imp could wake with, and leaves the guest alone
  readonly readPlan: (imp: HeldRecord, trigger: string) => Promise<MemoryPlan>;
  readonly withRoom: <T>(bytes: number, work: () => Promise<T>) => Promise<T>;

  // holds the guest for the work, and writes on its imp what a failure left of it
  readonly runHeld: <T>(imp: HeldRecord, work: () => Promise<T>) => Promise<T>;

  // pauses the guest, writes its memory, copies the disk, and lets the guest run on
  readonly writeMemory: (work: MemoryWrite) => Promise<void>;
}

type PausedCaptureRequest = Pick<
  CaptureDiskRequest,
  'id' | 'kind' | 'holds' | 'isHidden' | 'principal'
> & {
  // what asked for the memory, for the events of the imps that are made with it
  readonly trigger: string;
};

interface PausedCapture {
  readonly memoryID: string;
  readonly link: GuestLink;
}

// Captures the disk of a running imp and the memory that goes with it, for another imp. The pause
// stands in for the freeze of a disk capture.
export function createPausedCapture(deps: Readonly<PausedCaptureDeps>) {
  return async (
    imp: HeldRecord,
    request: Readonly<PausedCaptureRequest>,
  ): Promise<PausedCapture> => {
    const { trigger, ...stored } = request;

    invariant(isHeldRecord(imp), 'Capture requires a live imp turn.');

    const plan = await deps.readPlan(imp, trigger);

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
    const captured = await deps.withRoom(plan.roomBytes, () => deps.runHeld(imp, captureHeld));

    const memoryID = captured.memoryID;

    invariant(memoryID !== undefined, `the capture ${request.id} saved no memory`);

    return { memoryID, link: plan.link };
  };
}
