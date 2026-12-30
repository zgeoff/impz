import { toTagged } from '@zgeoff/std';
import type { Config } from '../config';
import { probeCaptureArrival } from '../core/capture/probe-capture-arrival';
import { createSavedFiles } from '../core/files/create-saved-files';
import type { Holds } from '../core/files/types';
import type { Transactions } from '../core/tables/create-transactions';
import type { FilesID, ImpID } from '../core/tables/types';
import { readPendingArtifactRemovals } from '../vm/storage/artifacts/read-pending-artifact-removals';
import { isRoomFailure } from '../vm/storage/is-room-failure';
import { readLiveStorage } from '../vm/storage/read-live-storage';
import { createImpdFileStorage } from './create-impd-file-storage';
import type { ImpdStorage } from './create-impd-storage';
import type { ImpdDeps } from './impd-deps';
import { probeSavedFileViews } from './recover-saved-file-paths';

interface ImpdFilesDeps {
  readonly stored: ImpdStorage;
  readonly core: Readonly<{
    transactions: Transactions;
    openHolds: (feature: string) => Holds;
  }>;
  readonly seal: (ids: readonly FilesID[], signal: AbortSignal) => Promise<unknown>;
}

export async function createImpdFiles(
  config: Pick<Config, 'dataDir'>,
  deps: Readonly<ImpdDeps>,
  filesDeps: Readonly<ImpdFilesDeps>,
) {
  const stored = filesDeps.stored;
  const transactions = filesDeps.core.transactions;

  const { recoverFileArrivals, ...savedFiles } = createSavedFiles({
    transactions,
    openHolds: filesDeps.core.openHolds,
    probeWorkArrival: probeCaptureArrival,
    storage: createImpdFileStorage({
      dataDir: config.dataDir,
      storage: deps.storage,
      run: deps.runCommand,
    }),
    now: deps.clock.now,
    gate: stored.storageGate,
    withGrowingRoom: stored.diskBudget.withGrowingRoom,
    checkRoom: stored.diskBudget.checkRoom,
    seal: async (ids, signal) => {
      await filesDeps.seal(ids, signal);
    },
    isDiskFull: isRoomFailure,
    sweep: async (request, reclaim) => {
      const arrivals = await reclaim();
      const before = await readPendingArtifactRemovals(deps.db);

      if (!request.isDryRun) {
        let pending = new Set(before);

        while (pending.size > 0) {
          await stored.storageGate.join(stored.readRetention());

          const remaining = await readPendingArtifactRemovals(deps.db);

          const previous = pending;

          const next = new Set(remaining.filter((id) => previous.has(id)));

          if (next.size === pending.size) {
            break;
          }

          pending = next;
        }
      }

      const readTracked = async () => {
        const rows = await deps.db.selectFrom('artifacts').select('id').execute();

        const after = new Set(rows.map((row) => row.id));

        const removed = request.isDryRun ? before : before.filter((id) => !after.has(id));

        return [...arrivals, ...removed];
      };

      if (request.onlyTracked) {
        return { removed: await readTracked(), kept: [] };
      }

      const result = await stored.storageGate.runAlone(async () => {
        const live = await readLiveStorage(deps.db);

        const swept = await deps.storage.dropUnnamed(live, {
          isDryRun: request.isDryRun,
          isOrphans: request.removesUnknown,
        });

        return {
          removed: [...(await readTracked()), ...swept.dropped.map((entry) => entry.id)],
          kept: swept.kept.map((entry) => ({
            name: entry.location,
            why: 'No record names this storage.',
          })),
        };
      }, 30_000);

      if (!result.ran) {
        throw new Error('Storage is busy.');
      }

      return result.value;
    },
    readDiskUse: async () => {
      const status = await stored.diskBudget.readStatus();
      const live = await readLiveStorage(deps.db);

      const byImp = new Map(
        [...live.impIds].flatMap((id) => {
          const measured = stored.diskUsage.read(id);

          return measured === undefined
            ? []
            : [
                [
                  toTagged<ImpID>(id),
                  {
                    bytes: measured.exclusiveBytes,
                    isUpperBound: measured.isUpperBound,
                  },
                ] as const,
              ];
        }),
      );

      return {
        room: {
          freeBytes: status.availableBytes,
          totalBytes: status.availableBytes + status.usedBytes,
          reservedBytes: status.pendingBytes + status.reserveBytes,
        },
        imps:
          byImp.size === 0
            ? null
            : {
                byImp,
                isPartial:
                  byImp.size < live.impIds.size ||
                  [...byImp.values()].some((entry) => entry.isUpperBound),
              },
      };
    },
  });

  const keepsReadHolds = await probeSavedFileViews(config.dataDir);

  await recoverFileArrivals(keepsReadHolds);

  stored.openImageFiles(savedFiles, transactions.transact);

  const templateHold = { holder: savedFiles.openHolds('templates').buildHolder('pending') };
  const forkHold = { holder: savedFiles.openHolds('forks').buildHolder('pending') };
  const backup = savedFiles.openHolds('backup');
  const runHold = { holder: backup.buildHolder('run') };
  const keptHolder = backup.buildHolder('kept');

  return {
    ...savedFiles,
    templateHold,
    forkHold,
    runHold,
    keptHolder,
    recoverCaptures: async (recover: () => Promise<void>) => {
      await recover();

      await transactions.transact(async (trx) => {
        await savedFiles.files.dropFiles(trx, templateHold);
        await savedFiles.files.dropFiles(trx, forkHold);
        await savedFiles.files.dropFiles(trx, runHold);
      });
    },
  };
}
