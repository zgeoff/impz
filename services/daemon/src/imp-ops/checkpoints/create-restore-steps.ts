import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { toLockedImp } from '../../imps/imps/imp-lock';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { ImpCheckpointHooks } from '../../imps/imps/imp-service';
import { buildImpDiskHolder } from '../../platform/db/build-imp-disk-holder';
import { readDiskHeldArtifactIds } from '../../platform/db/checkpoint-record';
import { writeNextBootCause } from '../../platform/db/list-cold-boots';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { writeImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeImpDisk } from '../../platform/db/write-imp-disk';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { usedMemoryFile } from '../../vm/sleep/used-memory-file';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { RestoreSteps } from './define-restore-operation';

export interface RestoreStepDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly imps: Pick<ImpCheckpointHooks, 'haltImp' | 'bootImp' | 'endSessionLogs'>;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'writeDiskStage' | 'removeDiskStage' | 'commitDiskStage' | 'openPart'
  >;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;

  // the imps whose restore runs in this process, each under its lock
  readonly held: ReadonlyMap<string, LockedImp>;
}

export function createRestoreSteps(deps: Readonly<RestoreStepDeps>): RestoreSteps {
  // the imp as its row is now, under the lock that the restore holds
  const readHeldImp = async (impId: string | null): Promise<LockedImp> => {
    const held = impId === null ? undefined : deps.held.get(impId);

    invariant(held !== undefined, `the restore of imp ${String(impId)} runs without its lock`);

    const row = await readImpById(deps.db, held.id);

    invariant(row !== undefined, `imp ${held.id} went while its restore held its lock`);

    return toLockedImp(held, row);
  };

  // retention removes the files of a sleep memory later, and until then a database restored from a
  // copy can have its tag back
  const writeMemoryUsed = async (impId: string): Promise<void> => {
    const memory = await deps.artifacts.readTagged(buildSleepTag(impId));

    if (memory !== undefined) {
      const memFile = await deps.storage.openPart(memory.storageKey, 'mem');

      usedMemoryFile.write(memFile);
    }
  };

  // On ZFS the restored disk is a clone of the checkpoint's snapshot, so the imp holds the checkpoint
  // for as long as that disk needs it, and lets go of the one its disk came from before.
  const writeDiskHold = async (
    trx: ImpTransaction,
    impId: string,
    checkpointId: string,
  ): Promise<void> => {
    const by = { holder: buildImpDiskHolder(impId) };

    const previous = await readDiskHeldArtifactIds(trx, impId);
    const held = await deps.artifacts.holdArtifact(checkpointId, by, trx);

    if (held.kind === 'refused') {
      throw new Error(`imp ${impId} cannot hold ${checkpointId}: ${held.refusal.code}`);
    }

    for (const artifactId of previous.filter((id) => id !== checkpointId)) {
      await deps.artifacts.releaseArtifact(artifactId, by, trx);
    }
  };

  const bootRestored = async (imp: LockedImp, signal: AbortSignal): Promise<string | null> => {
    try {
      // the row says stopped already, so this clears what the old guest left, such as its memory
      const stopped = await deps.imps.haltImp(imp, false);

      await deps.imps.endSessionLogs(stopped);
      await deps.imps.bootImp(stopped);

      return null;
    } catch (error) {
      // impd is stopping, and the next start boots the imp
      if (signal.aborted) {
        throw error;
      }

      logFailure(imp, 'the boot', error);

      return getErrorMessage(error).split('\n')[0] ?? '';
    }
  };

  return {
    writeStage: async (ctx) => {
      const imp = await readHeldImp(ctx.targetId);

      // first, so a cut step is undone
      await ctx.writeUndo({});
      await deps.storage.writeDiskStage(imp.id, ctx.operationId, ctx.params.storageKey);
    },

    removeStage: async (ctx) => {
      const imp = await readHeldImp(ctx.targetId);

      await deps.storage.removeDiskStage(imp.id, ctx.operationId);
    },

    // A sleeping imp has no VM to stop. It keeps its memory until the swap, so a cancel leaves it
    // asleep as it was.
    haltGuest: async (ctx) => {
      const imp = await readHeldImp(ctx.targetId);

      await ctx.writeUndo({});

      if (imp.vmId !== null) {
        await deps.imps.haltImp(imp, false);
      }
    },

    restartGuest: async (ctx) => {
      const imp = await readHeldImp(ctx.targetId);

      if (ctx.params.stateBefore !== 'running' || imp.state === 'running') {
        return;
      }

      try {
        // a VM that a failed stop left half dead may hold the disk
        const stopped = imp.vmId === null ? imp : await deps.imps.haltImp(imp, false);

        await deps.imps.bootImp(stopped);
      } catch (error) {
        // the imp's row says what went wrong, and names a VM that would not stop
        logFailure(imp, 'the return to the old disk', error);
      }
    },

    swapDisk: async (ctx) => {
      const imp = await readHeldImp(ctx.targetId);

      if (imp.vmId !== null) {
        return { kind: 'unchanged', why: `VM ${imp.vmId} may still hold the disk` };
      }

      const swap = await deps.storage.commitDiskStage(imp.id, ctx.operationId);

      if (swap.kind !== 'swapped') {
        return swap;
      }

      await writeMemoryUsed(imp.id);

      return {
        kind: 'done',

        // every fact about the new disk commits with the end of the step
        write: async (trx) => {
          const at = deps.now();

          if (deps.storage.kind === 'zfs') {
            await writeDiskHold(trx, imp.id, ctx.params.checkpointId);
          }

          await writeImpDisk(trx, {
            id: imp.id,
            at,
            diskBytes: swap.diskBytes,
            isGrowPending: false,
          });

          await writeNextBootCause(trx, imp.id, 'restore');

          const memory = await deps.artifacts.readTagged(buildSleepTag(imp.id), trx);

          if (memory !== undefined) {
            await deps.artifacts.releaseArtifact(memory.id, { tag: buildSleepTag(imp.id) }, trx);
          }

          if (imp.state === 'sleeping') {
            await writeImpStateChange(trx, {
              id: imp.id,
              at,
              change: { reason: 'stopped', state: 'stopped', vmId: null },
            });
          }
        },
      };
    },

    // The restore has happened by now, so a boot that fails leaves the imp for a person to look into
    // and the operation succeeds. A restart that finds the imp up, or its boot failed, boots nothing.
    bootGuest: async (ctx) => {
      const imp = await readHeldImp(ctx.targetId);

      const stateBefore = ctx.params.stateBefore;
      const wasAwake = stateBefore === 'running' || stateBefore === 'sleeping';

      const bootError =
        wasAwake && imp.state === 'stopped' ? await bootRestored(imp, ctx.signal) : imp.error;

      const booted = await readHeldImp(ctx.targetId);

      return {
        result: { state: booted.state, bootError },
        write: async (trx) => {
          await writeImpStateChange(trx, {
            id: booted.id,
            at: deps.now(),
            change: {
              reason: 'restored',
              detail: { trigger: ctx.params.checkpointId },
              state: booted.state,
            },
          });
        },
      };
    },
  };
}

function logFailure(imp: LockedImp, what: string, error: unknown): void {
  getImpdLogger('imps')
    .with({ imp: imp.name })
    .warning('{what} of a checkpoint restore failed: {error}', {
      what,
      error: getErrorMessage(error),
    });
}
