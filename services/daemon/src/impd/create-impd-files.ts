import { toTagged } from '@zgeoff/std';
import type { Config } from '../config';
import { probeCaptureArrival } from '../core/capture/probe-capture-arrival';
import { readPendingArtifactRemovals } from '../core/files/artifacts/read-pending-artifact-removals';
import { createSavedFiles } from '../core/files/create-saved-files';
import { readLiveStorage } from '../core/files/read-live-storage';
import type { Holds } from '../core/files/types';
import type { Transactions } from '../core/tables/create-transactions';
import type { FilesID, ImpID } from '../core/tables/types';
import { isRoomFailure } from '../vm/storage/is-room-failure';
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
          await stored.readRetention()();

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

      const swept = await deps.storage.dropUnnamed(
        () => readLiveStorage(deps.db, stored.publishingKeys),
        { isDryRun: request.isDryRun, isOrphans: request.removesUnknown },
      );

      return {
        removed: [...(await readTracked()), ...swept.dropped.map((entry) => entry.id)],
        kept: swept.kept.map((entry) => ({
          name: entry.location,
          why: 'No record names this storage.',
        })),
      };
    },
    readDiskUse: async () => {
      const status = await stored.diskBudget.readStatus();
      const imps = await deps.db.selectFrom('imps').select('id').execute();

      const byImp = new Map(
        imps.flatMap((imp) => {
          const measured = stored.diskUsage.read(imp.id);

          return measured === undefined
            ? []
            : [
                [
                  toTagged<ImpID>(imp.id),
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
          byImp.size === 0 && imps.length > 0
            ? null
            : {
                byImp,
                isPartial:
                  byImp.size < imps.length ||
                  [...byImp.values()].some((entry) => entry.isUpperBound),
              },
      };
    },
  });

  const keepsReadHolds = await probeSavedFileViews(config.dataDir);

  await recoverFileArrivals(keepsReadHolds);

  stored.openImageFiles(savedFiles, transactions.transact);

  const forkHold = { holder: savedFiles.openHolds('forks').buildHolder('pending') };
  const backup = savedFiles.openHolds('backup');
  const runHold = { holder: backup.buildHolder('run') };
  const restoreHold = { holder: backup.buildHolder('restore') };
  const keptHolder = backup.buildHolder('kept');

  return {
    ...savedFiles,
    forkHold,
    runHold,
    restoreHold,
    keptHolder,
    recoverCaptures: async (recover: () => Promise<void>) => {
      await recover();

      await transactions.transact(async (trx) => {
        await savedFiles.files.dropFiles(trx, runHold);
        await savedFiles.files.dropFiles(trx, restoreHold);
      });
    },
  };
}
