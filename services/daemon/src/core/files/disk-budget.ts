import { AsyncLocalStorage } from 'node:async_hooks';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import type { DiskRoom } from '../../platform/process/disk-room';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildDiskFullRefusal } from '../errors/build-disk-full-refusal';
import { RefusalError } from '../errors/refusal-error';

const GIB = 1024 ** 3;
const RESERVE_MIN_BYTES = 5 * GIB;
const RESERVE_FRACTION = 0.05;

interface DiskStatus {
  readonly usedBytes: number;
  readonly availableBytes: number;
  readonly pendingBytes: number;
  readonly reserveBytes: number;
  readonly isLow: boolean;
}

type WithRoomCredit = <T>(writtenBytes: number, work: () => Promise<T>) => Promise<T>;

type GrowRoomTask<T> = (
  grow: (totalBytes: number, writtenBytes: number) => Promise<void>,
  withRoomCredit: WithRoomCredit,
) => Promise<T>;

export interface DiskBudget extends DiskRoom {
  readonly withGrowingRoom: <T>(task: GrowRoomTask<T>) => Promise<T>;

  // holds the room for the release delay, which covers a write that follows the check
  readonly requireRoom: (bytes: number) => Promise<void>;

  // refuses as `requireRoom` does and holds nothing, for a check whose writes come under a later
  // hold of their own
  readonly checkRoom: (bytes: number) => Promise<void>;
  readonly readStatus: () => Promise<DiskStatus>;
}

interface DiskBudgetDeps {
  readonly storage: Pick<StorageBackend, 'readUsage'>;
  readonly reserveBytes: number | null;

  // ZFS shows a write's blocks in `available` only once its transaction group
  // commits, about 5 s after the write
  readonly releaseDelayMs?: number;
  readonly startTimer?: StartTimer;
}

export function createDiskBudget(deps: DiskBudgetDeps): DiskBudget {
  const mutex = buildKeyedMutex();

  const roomCredit = new AsyncLocalStorage<() => number>();

  const startTimer: StartTimer =
    deps.startTimer ?? ((fire, durationMs) => startRealTimer(fire, durationMs, { isUnref: true }));

  const ledger = { pendingBytes: 0, wasLow: false };

  const readStatus = async (): Promise<DiskStatus> => {
    const usage = await deps.storage.readUsage();

    const sizeBytes = usage.usedBytes + usage.availableBytes;

    const reserveBytes =
      deps.reserveBytes ?? Math.max(RESERVE_MIN_BYTES, Math.round(sizeBytes * RESERVE_FRACTION));

    const free = usage.availableBytes - ledger.pendingBytes;
    const isLow = free < 2 * reserveBytes;
    const isEpisodeOver = free >= 2 * reserveBytes + GIB;

    if (isLow ? !ledger.wasLow : ledger.wasLow && isEpisodeOver) {
      ledger.wasLow = isLow;

      if (isLow) {
        getImpdLogger('disk').warning(
          'low on disk: {freeGib} GiB free, the reserve is {reserveGib} GiB',
          {
            freeGib: String(Math.round(free / GIB)),
            reserveGib: String(Math.round(reserveBytes / GIB)),
          },
        );
      } else {
        getImpdLogger('disk').info('disk space is back above twice the reserve');
      }
    }

    return { ...usage, pendingBytes: ledger.pendingBytes, reserveBytes, isLow };
  };

  const requireFree = async (bytes: number, writtenBytes: number): Promise<void> => {
    const status = await readStatus();

    const free = status.availableBytes - status.pendingBytes + writtenBytes;

    if (free - bytes < status.reserveBytes) {
      throw new RefusalError(buildDiskFullRefusal(Math.max(0, free), status.reserveBytes, bytes));
    }
  };

  const holdRoom = (bytes: number, readWrittenBytes: () => number = () => 0) =>
    mutex.runExclusive('ledger', async () => {
      await requireFree(bytes, readWrittenBytes());

      ledger.pendingBytes += bytes;
    });

  const removeHold = (bytes: number) => {
    const delayMs = deps.releaseDelayMs ?? 0;

    if (delayMs === 0 || bytes === 0) {
      ledger.pendingBytes -= bytes;

      return;
    }

    startTimer(() => {
      ledger.pendingBytes -= bytes;
    }, delayMs);
  };

  const withRoom = async <T>(bytes: number, task: () => Promise<T>): Promise<T> => {
    await holdRoom(bytes);

    try {
      return await task();
    } finally {
      removeHold(bytes);
    }
  };

  const withGrowingRoom = async <T>(task: GrowRoomTask<T>): Promise<T> => {
    const held = { bytes: 0, isOpen: true };
    const written = { bytes: 0 };
    const readWrittenBytes = () => Math.min(held.bytes, written.bytes);

    const grow = async (totalBytes: number, writtenBytes: number) => {
      const more = totalBytes - held.bytes;

      written.bytes = writtenBytes;

      if (more > 0) {
        await holdRoom(more, readWrittenBytes);

        held.bytes += more;
      }
    };

    // A nested preflight on this write credits the bytes already counted by the filesystem.
    const withRoomCredit: WithRoomCredit = (bytes, work) =>
      roomCredit.run(() => (held.isOpen ? Math.min(held.bytes, bytes) : 0), work);

    try {
      return await task(grow, withRoomCredit);
    } finally {
      held.isOpen = false;

      removeHold(held.bytes);
    }
  };

  return {
    withRoom,
    withGrowingRoom,
    requireRoom: (bytes) => withRoom(bytes, () => Promise.resolve()),
    checkRoom: (bytes) =>
      mutex.runExclusive('ledger', () => requireFree(bytes, roomCredit.getStore()?.() ?? 0)),
    readStatus,
  };
}
