import { toApiCheckpoint } from '../api/to-api-checkpoint';
import type { Config } from '../config';
import type { createSyncedDiskCapture } from '../core/capture/create-synced-disk-capture';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import type { DiskBudget } from '../core/files/disk-budget';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { HeldRecord } from '../core/turns/types';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpDatabase } from '../platform/db/open-database';
import { ImpdError, isImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { buildTargetCaller } from '../services/access/build-target-caller';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { buildCheckpointStore } from './build-checkpoint-store';
import type { CheckpointDeps } from './create-parts';
import type { PART_COLUMNS } from './generated-parts/part-columns';

export type CheckpointCore = Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'readLegacyQueries' | 'transact' | 'transactions'
>;

interface RestoreSource {
  readonly id: string;
  readonly storageKey: string;
  readonly identity?: Readonly<{ origin: string; wasPending: boolean }> | undefined;
}

interface CheckpointHost {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly files: CheckpointDeps['files'];
  readonly begin: CheckpointDeps['begin'];
  readonly withImp: <T>(
    target: CheckedTarget,
    work: (held: HeldRecord) => Promise<T>,
  ) => Promise<T>;
  readonly captureDisk: ReturnType<typeof createSyncedDiskCapture>;
  readonly startRestore: (
    imp: HeldRecord,
    source: RestoreSource,
    target: CheckedTarget,
  ) => Promise<unknown>;
  readonly storage: Pick<StorageBackend, 'readPartState'>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;

  // runs the retention reconciler and waits for its pass to end
  readonly readRetention: () => () => Promise<void>;
}

export function buildCheckpointDeps(
  config: Pick<Config, 'checkpointMaxCount' | 'checkpointMaxBytes'>,
  core: CheckpointCore,
  host: CheckpointHost,
): CheckpointDeps {
  const readDiskState = (storageKey: string) => host.storage.readPartState(storageKey, 'disk');

  return {
    store: buildCheckpointStore(host.db),
    openStore: (trx) => buildCheckpointStore(core.readLegacyQueries(trx)),
    transact: core.transact,
    toCheckpoint: toApiCheckpoint,
    appendRemoved: (trx, checkpoint) =>
      core.transactions.write(trx, async (active) => {
        active.markMutation();

        await buildCheckpointStore(active.db).appendEvent(
          active.atMs,
          'CheckpointRemoved',
          checkpoint,
        );
      }),
    writeImp: core.imps.writeImp,
    files: host.files,
    begin: host.begin,
    withImp: (call, work) => {
      const principal = call.caller.principal;

      const target = {
        kind: 'resolved' as const,
        imp: call.imp,
        caller: buildTargetCaller(principal),
        by: call.by,
      };

      return host.withImp(target, (held) =>
        work({
          imp: { ...held, vmID: held.vmId },
          capture: (request) =>
            refuseCancelled(
              host.captureDisk(held, {
                id: request.id,
                kind: 'checkpoint',
                holds: [{ holder: request.hold.holder, label: request.hold.label ?? null }],
                principal: formatOperationPrincipal(principal.id),
              }),
            ),
          restore: (checkpoint) => refuseCancelled(host.startRestore(held, checkpoint, target)),
        }),
      );
    },
    readDiskState,
    probeDisk: async (checkpoint) => {
      const state = await readDiskState(checkpoint.storageKey);

      if (state === 'unreadable') {
        throw new ImpdError('INTERNAL_SERVER_ERROR', {
          message: `Could not read the disk of checkpoint ${checkpoint.id}.`,
        });
      }

      return state === 'present';
    },
    requireRoom: () => host.diskBudget.requireRoom(0),
    runRetention: () => host.readRetention()(),
    limits: { maxCount: config.checkpointMaxCount, maxBytes: config.checkpointMaxBytes },
    nowMs: host.now,
    logWarning: (message, fields) => {
      getImpdLogger('storage').warning(message, fields ?? {});
    },
    buildLog: (impName) => {
      const logger = getImpdLogger('imps').with({ imp: impName });

      return {
        info: (message, fields) => {
          logger.info(message, fields ?? {});
        },
        warn: (message, fields) => {
          logger.warning(message, fields ?? {});
        },
        error: (message, fields) => {
          logger.error(message, fields ?? {});
        },
      };
    },
  };
}

async function refuseCancelled(work: Promise<unknown>): Promise<Refused | null> {
  try {
    await work;

    return null;
  } catch (error) {
    if (isImpdError(error, 'CANCELLED')) {
      return buildRefused(error.code, error.message);
    }

    throw error;
  }
}
