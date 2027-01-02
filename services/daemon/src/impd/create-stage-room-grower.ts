import type { FileStorage, WriteStage } from '../core/files/types';
import { DISK_TIMEOUT_MS } from '../vm/storage/constants';
import { diskDeadline } from '../vm/storage/disk-deadline';
import { isDiskFullError } from '../vm/storage/is-disk-full-error';
import { runDiskMutation } from '../vm/storage/run-disk-mutation';

interface StageRoomDeps {
  readonly roomBytes: number;
  readonly growRoom: Parameters<FileStorage['stage']>[2];
  readonly readWrittenBytes: () => Promise<number>;
  readonly readCloneWrittenBytes: (() => Promise<number | null>) | null;
}

export function createStageRoomGrower(deps: Readonly<StageRoomDeps>): Parameters<WriteStage>[1] {
  const readCloneWrittenBytes = deps.readCloneWrittenBytes;
  let heldBytes = deps.roomBytes;

  return async (bytes, cancellation) => {
    cancellation?.throwIfAborted();

    if (readCloneWrittenBytes === null) {
      const writtenBytes = await deps.readWrittenBytes();

      cancellation?.throwIfAborted();

      await deps.growRoom(bytes, writtenBytes);

      cancellation?.throwIfAborted();

      return;
    }

    const signals = [diskDeadline.getStore(), cancellation, AbortSignal.timeout(DISK_TIMEOUT_MS)];
    const deadline = AbortSignal.any(signals.filter((signal) => signal !== undefined));
    const creditLimitBytes = heldBytes;

    await runDiskMutation(async () => {
      const measuredBytes = await readCloneWrittenBytes();

      if (measuredBytes === null) {
        const writtenBytes = await deps.readWrittenBytes();

        deadline.throwIfAborted();

        await deps.growRoom(bytes, writtenBytes);

        return;
      }

      let creditBytes = Math.min(creditLimitBytes, measuredBytes);

      for (;;) {
        deadline.throwIfAborted();

        try {
          await deps.growRoom(bytes, creditBytes);

          return;
        } catch (error) {
          deadline.throwIfAborted();

          if (!isDiskFullError(error) || creditBytes >= creditLimitBytes) {
            throw error;
          }

          // More than one ZFS transaction group can commit between separately sampled checks.
          const latestBytes = await readCloneWrittenBytes();

          if (latestBytes === null || latestBytes <= creditBytes) {
            throw error;
          }

          creditBytes = Math.min(creditLimitBytes, latestBytes);
        }
      }
    }, deadline);

    heldBytes = Math.max(heldBytes, bytes);
  };
}
