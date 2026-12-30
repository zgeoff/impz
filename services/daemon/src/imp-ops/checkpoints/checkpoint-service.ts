import { formatImpRef } from '@impz/api';
import type { Checkpoint, CheckpointDetail, Imp, KeptCheckpoint, PrincipalId } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { HeldRecord } from '../../core/turns/types';
import { buildSourceChangedError } from '../../features/forks/build-source-changed-error';
import { requireSameCopySource } from '../../features/forks/require-same-copy-source';
import { resolveLiveForkInput } from '../../features/forks/resolve-live-fork-input';
import { toCopyTarget } from '../../features/forks/to-copy-target';
import type { ForkRequest, ForkedImp, LiveForkDeps } from '../../features/forks/types';
import type { ImpCheckpointHooks, StartRestore } from '../../imps/imps/imp-service';
import {
  appendCheckpointEvent,
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpoint,
  readCheckpointDetails,
  removeCheckpointPins,
  toApiCheckpoint,
  toApiCheckpointDetail,
  toApiKeptCheckpoint,
} from '../../platform/db/checkpoint-record';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import type { ImpRecord } from '../../platform/db/list-imps';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveGuard } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildConflictError,
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import { isImpNotFound } from './is-imp-not-found';
import { pickCheckpointBudgetRefusal } from './pick-checkpoint-budget-refusal';

export { captureHooks } from './create-checkpoint-artifact';
export const CHECKPOINT_ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const CHECKPOINT_ID_PREFIX = 'cp-';

export interface CheckpointService {
  readonly createCheckpoint: (target: ImpTarget, label: string | undefined) => Promise<Checkpoint>;
  readonly listCheckpoints: (target: ImpTarget) => Promise<Checkpoint[]>;
  readonly removeCheckpoint: (target: ImpTarget, ref: string, guard?: LiveGuard) => Promise<void>;
  readonly restoreCheckpoint: (target: ImpTarget, ref: string) => Promise<Imp>;

  // `subject` names the caller in the pin's holder
  readonly pinCheckpoint: (
    target: ImpTarget,
    ref: string,
    subject: string,
    guard?: LiveGuard,
  ) => Promise<void>;

  // A caller scoped to some imps drops only its own pin; any other caller drops every pin.
  readonly unpinCheckpoint: (
    target: ImpTarget,
    ref: string,
    caller: Readonly<{ subject: string; isScoped: boolean }>,
    guard?: LiveGuard,
  ) => Promise<void>;
  readonly listCheckpointDetails: (target: ImpTarget) => Promise<CheckpointDetail[]>;
  readonly listKeptCheckpoints: () => Promise<KeptCheckpoint[]>;
  readonly unpinKeptCheckpoint: (checkpointId: string, guard?: LiveGuard) => Promise<void>;

  // A fork copies the disk. With `memory`, it copies the memory of a running source too, and the
  // fork's first wake gives its guest a new identity.
  readonly forkImp: (
    request: Readonly<ForkRequest & { readonly memory?: boolean | undefined }>,
  ) => Promise<ForkedImp>;
}

export interface CheckpointServiceDeps extends LiveForkDeps {
  readonly config: Pick<ImpOpsConfig, 'checkpointMaxCount' | 'checkpointMaxBytes'>;
  readonly storage: Pick<StorageBackend, 'readPartState'>;
  readonly forkDisk: (request: Readonly<ForkRequest>) => Promise<ForkedImp>;
  readonly imps: ImpCheckpointHooks;
  readonly startRestore: StartRestore;
  readonly captureCheckpoint: (
    imp: HeldRecord,
    label: string | undefined,
    caller?: PrincipalId,
  ) => Promise<Checkpoint>;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact'>;

  // runs the retention reconciler and waits for its pass to end
  readonly readRetention: () => () => Promise<void>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
}

/* @internal */
export function isValidCheckpointLabel(label: string): boolean {
  return label !== 'sleep' && !label.startsWith(CHECKPOINT_ID_PREFIX);
}

export function createCheckpointService(deps: CheckpointServiceDeps): CheckpointService {
  const forkMemory = async (request: Readonly<ForkRequest>): Promise<ForkedImp> => {
    if (request.checkpoint !== undefined) {
      throw new ImpdError('BAD_REQUEST', {
        message: 'a memory fork copies a running imp; it takes no checkpoint',
      });
    }

    const { caller, ...target } = request.source;

    using portsHold = new DisposableStack();

    const source = await deps.imps.withImp(toCopyTarget(request.source), async (imp) => {
      const resolved = await resolveLiveForkInput(deps, request, imp, portsHold);

      // refused before the fork's row exists
      await deps.imps.memoryFork.require(imp);

      return { ...resolved, imp };
    });

    const copyMemory = async (fork: HeldRecord): Promise<void> => {
      try {
        await deps.imps.withImp(
          target,
          async (imp) => {
            requireSameCopySource(target, imp, source.imp, undefined);

            await deps.imps.memoryFork.run(imp, fork);
          },
          { fork: { kind: 'memory', sourceID: source.imp.id, destinationID: fork.id } },
        );
      } catch (error) {
        throw isImpNotFound(error) ? buildSourceChangedError(target) : error;
      } finally {
        portsHold.dispose();
      }
    };

    const fork = await deps.imps.createImp({
      ...source.input,
      diskMib: Math.ceil(source.copy.definition.diskBytes / (1024 * 1024)),
      memoryFork: copyMemory,
    });

    return { imp: fork, sourceId: source.imp.id, left: source.copy.left };
  };

  const runRetention = async (impName: string): Promise<void> => {
    try {
      await deps.readRetention()();
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: impName })
        .warning('retention could not remove the files of a checkpoint: {error}', {
          error: getErrorMessage(error),
        });
    }
  };

  const readCheckpointOrThrow = async (imp: ImpRecord, ref: string): Promise<CheckpointRecord> => {
    const checkpoint = await readCheckpoint(deps.db, imp.id, ref);

    if (checkpoint === undefined) {
      throw buildNotFoundError('checkpoint', ref);
    }

    return checkpoint;
  };

  return {
    createCheckpoint: (target, label) =>
      deps.imps.withImp(target, async (imp) => {
        if (label !== undefined) {
          if (!isValidCheckpointLabel(label)) {
            throw new ImpdError('BAD_REQUEST', {
              message:
                label === 'sleep'
                  ? 'a label must not be sleep'
                  : `a label must not start with ${CHECKPOINT_ID_PREFIX}`,
            });
          }

          const taken = await readCheckpoint(deps.db, imp.id, label);

          if (taken !== undefined) {
            throw buildConflictError('checkpoint', label);
          }
        }

        // under the imp's lock, so two creates never both pass at the limit
        const held = await listCheckpoints(deps.db, imp.id);

        const refusal = pickCheckpointBudgetRefusal(
          {
            count: held.length,
            bytes: held.reduce((sum, checkpoint) => sum + checkpoint.diskBytes, 0),
          },
          { maxCount: deps.config.checkpointMaxCount, maxBytes: deps.config.checkpointMaxBytes },
          imp.diskBytes,
        );

        if (refusal !== null) {
          throw new ImpdError('CHECKPOINT_BUDGET_EXCEEDED', {
            message: `${formatImpRef(imp)} holds ${String(refusal.used)} of ${String(refusal.limit)} ${refusal.budget === 'count' ? 'checkpoints' : 'checkpoint bytes'}; delete one first (IMP_CHECKPOINT_MAX_${refusal.budget.toUpperCase()})`,
            data: refusal,
          });
        }

        const started = performance.now();

        const checkpoint = await deps.captureCheckpoint(imp, label, target.caller?.id);

        const durationMs = Math.round(performance.now() - started);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('checkpoint {id} in {durationMs}ms', {
            id: checkpoint.id,
            durationMs: String(durationMs),
          });

        return checkpoint;
      }),

    listCheckpoints: async (target) => {
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      const checkpoints = await listCheckpoints(deps.db, imp.id);

      return checkpoints.map((checkpoint) => toApiCheckpoint(checkpoint));
    },

    listCheckpointDetails: async (target) => {
      const imp = await readImpByTarget(deps.db, target);

      if (imp === undefined) {
        throw buildNotFoundError('imp', formatImpTarget(target));
      }

      const checkpoints = await listCheckpoints(deps.db, imp.id);
      const details = await readCheckpointDetails(deps.db, checkpoints);

      return details.map((detail) => toApiCheckpointDetail(detail));
    },

    listKeptCheckpoints: async () => {
      const kept = await listKeptCheckpoints(deps.db, null);

      return kept.map((detail) => toApiKeptCheckpoint(detail));
    },

    pinCheckpoint: (target, ref, subject, guard) =>
      deps.imps.withImp(target, async (imp) => {
        const checkpoint = await readCheckpointOrThrow(imp, ref);

        await withImpTransaction(deps.db, async (trx) => {
          await guard?.(trx);

          const held = await deps.artifacts.holdArtifact(
            checkpoint.id,
            { holder: `pin:${subject}` },
            trx,
          );

          if (held.kind === 'refused') {
            throw buildNotFoundError('checkpoint', ref);
          }
        });
      }),

    unpinCheckpoint: (target, ref, caller, guard) =>
      deps.imps.withImp(target, async (imp) => {
        const checkpoint = await readCheckpointOrThrow(imp, ref);

        const ownSubject = caller.isScoped ? caller.subject : null;

        await removeCheckpointPins(deps.db, checkpoint.id, ownSubject, guard);
      }),

    unpinKeptCheckpoint: async (checkpointId, guard) => {
      const kept = await listKeptCheckpoints(deps.db, null);

      if (!kept.some((detail) => detail.checkpoint.id === checkpointId)) {
        throw buildNotFoundError('checkpoint', checkpointId);
      }

      await removeCheckpointPins(deps.db, checkpointId, null, guard);
      await runRetention(checkpointId);
    },

    removeCheckpoint: async (target, ref, guard) => {
      const impName = await deps.imps.withImp(target, async (imp) => {
        const checkpoint = await readCheckpointOrThrow(imp, ref);

        // the label and the imp's hold go together, and retention removes the files once no other
        // imp holds the checkpoint
        await withImpTransaction(deps.db, async (trx, at) => {
          await guard?.(trx);

          if (checkpoint.label !== null) {
            await deps.artifacts.releaseArtifact(
              checkpoint.id,
              { tag: { scope: { imp: imp.id }, name: checkpoint.label } },
              trx,
            );
          }

          await deps.artifacts.releaseArtifact(checkpoint.id, { holder: `imp:${imp.id}` }, trx);

          await appendCheckpointEvent(trx, at, 'CheckpointRemoved', checkpoint);
        });

        return imp.name;
      });

      await runRetention(impName);
    },

    restoreCheckpoint: (target, ref) =>
      deps.imps.withImp(target, async (imp) => {
        const checkpoint = await readCheckpointOrThrow(imp, ref);

        if (imp.state === 'creating') {
          throw buildInvalidStateError(
            imp.state,
            ['running', 'sleeping', 'stopped', 'error'],
            'restore',
          );
        }

        if (imp.state !== 'running' && imp.vmId !== null) {
          throw new ImpdError('VM_ALIVE', {
            message: 'Stop the surviving VM before restoring its disk.',
          });
        }

        const state = await deps.storage.readPartState(checkpoint.storageKey, 'disk');

        if (state === 'missing') {
          throw new ImpdError('FILES_MISSING', {
            message: `Checkpoint ${checkpoint.id} has no disk to restore.`,
          });
        }

        if (state === 'unreadable') {
          throw new ImpdError('INTERNAL_SERVER_ERROR', {
            message: `Could not read the disk of checkpoint ${checkpoint.id}.`,
          });
        }

        await deps.diskBudget.requireRoom(0);

        const restored = await deps.startRestore(imp, checkpoint, target.caller);

        return deps.imps.toApi(restored);
      }),

    forkImp: (request) => (request.memory === true ? forkMemory(request) : deps.forkDisk(request)),
  };
}
