import { isDeepStrictEqual } from 'node:util';
import { formatImpRef } from '@impz/api';
import type {
  Checkpoint,
  CheckpointDetail,
  Imp,
  ImpAttributes,
  KeptCheckpoint,
  PrincipalId,
} from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import { exportTwin } from '../../core/definition/export-twin';
import type { Left } from '../../core/definition/types';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { createConsistentDisk } from '../../imps/imps/create-consistent-disk';
import type { DiskFreezer } from '../../imps/imps/create-consistent-disk';
import type { ImpCheckpointHooks } from '../../imps/imps/imp-service';
import { updateLockedImpState } from '../../imps/imps/update-locked-imp-state';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { buildImpDiskHolder } from '../../platform/db/build-imp-disk-holder';
import {
  appendCheckpointEvent,
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpoint,
  readCheckpointDetails,
  readDiskHeldArtifactIds,
  removeCheckpointPins,
  toApiCheckpoint,
  toApiCheckpointDetail,
  toApiKeptCheckpoint,
} from '../../platform/db/checkpoint-record';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import { readImageArtifact } from '../../platform/db/create-image';
import { writeNextBootCause } from '../../platform/db/list-cold-boots';
import { updateImpDisk } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readEgressPolicy } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireApprovedPlacement } from '../../platform/db/require-approved-placement';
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
import { createCheckpointArtifact } from './create-checkpoint-artifact';
import { isImpNotFound } from './is-imp-not-found';
import { pickCheckpointBudgetRefusal } from './pick-checkpoint-budget-refusal';

export const CHECKPOINT_ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const CHECKPOINT_ID_PREFIX = 'cp-';

interface ForkInput {
  readonly source: ImpTarget;
  readonly name: string;
  readonly checkpoint?: string | undefined;

  // forks the running source's memory with its disk: the fork wakes with the source's processes
  // running, under a new identity
  readonly memory?: boolean | undefined;

  // the fork's project and labels; the source's when left out, and none for a null project
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;

  // the source as the access check read it; the fork fails when the source's project or labels no
  // longer match, so a fork never inherits a placement the check did not see. None when impd
  // itself forks.
  readonly approved?: Readonly<ImpAttributes> | undefined;

  // the caller, who owns the fork; none when impd itself forks
  readonly owner?: PrincipalId | null;
}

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
  readonly forkImp: (input: ForkInput) => Promise<ForkedImp>;
}

interface ForkedImp {
  readonly imp: Imp;
  readonly sourceId: string;
  readonly left: readonly Left[];
}

export interface CheckpointServiceDeps {
  readonly config: Pick<ImpOpsConfig, 'checkpointMaxCount' | 'checkpointMaxBytes'>;
  readonly db: ImpDatabase;
  readonly imps: ImpCheckpointHooks;
  readonly storage: Pick<
    StorageBackend,
    'kind' | 'resolveImpPaths' | 'restoreImpDisk' | 'createImpDisk'
  >;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact' | 'releaseArtifact'>;

  // runs the retention reconciler and waits for its pass to end
  readonly readRetention: () => () => Promise<void>;
  readonly freezer?: DiskFreezer;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
}

/* @internal */
export function isValidCheckpointLabel(label: string): boolean {
  return !label.startsWith(CHECKPOINT_ID_PREFIX);
}

export function createCheckpointService(deps: CheckpointServiceDeps): CheckpointService {
  const removeRefusedFork = async (name: string, forkId: string | null): Promise<void> => {
    if (forkId === null) {
      return;
    }

    await deps.imps.destroyImpId(forkId).catch((error: unknown) => {
      getImpdLogger('imps')
        .with({ imp: name })
        .warning('a refused fork left the imp: {error}', { error: getErrorMessage(error) });
    });
  };

  const storage = deps.storage;

  const withConsistentDisk = createConsistentDisk({
    imps: deps.imps,
    freezer: deps.freezer,
  });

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

  // On ZFS the restored disk is a clone of the checkpoint's snapshot, so the imp holds the
  // checkpoint for as long as that disk needs it, and lets go of the one its disk came from before.
  const holdRestoredDisk = async (imp: ImpRecord, checkpointId: string): Promise<void> => {
    const impId = imp.id;

    const previous = await readDiskHeldArtifactIds(deps.db, impId);

    await withImpTransaction(deps.db, async (trx) => {
      const held = await deps.artifacts.holdArtifact(
        checkpointId,
        { holder: buildImpDiskHolder(impId) },
        trx,
      );

      if (held.kind === 'refused') {
        throw new Error(`imp ${impId} cannot hold ${checkpointId}: ${held.refusal.code}`);
      }

      for (const artifactId of previous.filter((id) => id !== checkpointId)) {
        await deps.artifacts.releaseArtifact(
          artifactId,
          { holder: buildImpDiskHolder(impId) },
          trx,
        );
      }
    });
  };

  return {
    createCheckpoint: (target, label) =>
      deps.imps.withImp(target, async (imp) => {
        if (label !== undefined) {
          if (!isValidCheckpointLabel(label)) {
            throw new ImpdError('BAD_REQUEST', {
              message: `a label must not start with ${CHECKPOINT_ID_PREFIX}`,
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

        await deps.diskBudget.requireRoom(0);

        const checkpoint = await withConsistentDisk(imp, 'checkpoint', () =>
          createCheckpointArtifact(deps, {
            impId: imp.id,
            label: label ?? null,
            diskBytes: imp.diskBytes,
          }),
        );

        const durationMs = Math.round(performance.now() - started);

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('checkpoint {id} in {durationMs}ms', {
            id: checkpoint.id,
            durationMs: String(durationMs),
          });

        return toApiCheckpoint(checkpoint);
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

        const wasAwake = imp.state === 'running' || imp.state === 'sleeping';
        const started = performance.now();

        const halted = await storage.restoreImpDisk(imp.id, checkpoint.storageKey, async () => {
          const stopped = await deps.imps.haltImp(imp, 'restart');

          // The halt dropped the imp's sleep memory, which holds the old disk's page cache and
          // must never pair with the new disk.
          return stopped;
        });

        if (storage.kind === 'zfs') {
          await holdRestoredDisk(imp, checkpoint.id);
        }

        const resized = await updateImpDisk(deps.db, imp.id, {
          diskBytes: checkpoint.diskBytes,
          isGrowPending: false,
        });

        const sized = toHeldRecord(halted, resized);

        if (!wasAwake) {
          await writeNextBootCause(deps.db, imp.id, 'restore');
        }

        const booted = wasAwake ? await deps.imps.bootImp(sized) : sized;
        const durationMs = Math.round(performance.now() - started);

        const restored = await updateLockedImpState(deps.db, booted, {
          reason: 'restored',
          detail: { durationMs, trigger: checkpoint.id },
          state: booted.state,
        });

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('restored {id} in {durationMs}ms', {
            id: checkpoint.id,
            durationMs: String(durationMs),
          });

        return deps.imps.toApi(restored);
      }),

    forkImp: async (input) => {
      // The fork's one credential check runs first in the transaction that writes the fork's row,
      // so the source's locks here name no caller: the first only reads, and a check in the second
      // would leave a fork half made.
      const { caller, ...sourceTarget } = input.source;
      const isMemoryFork = input.memory === true;

      if (isMemoryFork && input.checkpoint !== undefined) {
        throw new ImpdError('BAD_REQUEST', {
          message: 'a memory fork copies a running imp; it takes no checkpoint',
        });
      }

      const source = await deps.imps.withImp(sourceTarget, async (imp) => {
        if (input.approved !== undefined) {
          requireApprovedPlacement(imp, input.approved);
        }

        const policy = await readEgressPolicy(deps.db, imp.id);

        const checkpoint =
          input.checkpoint === undefined
            ? null
            : await readCheckpointOrThrow(imp, input.checkpoint);

        if (checkpoint === null && imp.state === 'creating') {
          throw buildInvalidStateError(
            imp.state,
            ['running', 'sleeping', 'stopped', 'error'],
            'fork',
          );
        }

        // refused before the fork's row exists
        if (isMemoryFork) {
          await deps.imps.memoryFork.require(imp);
        }

        return {
          id: imp.id,
          copy: exportTwin(imp, policy),
          policy,
          imageArtifactId: imp.imageArtifactId,
          checkpointArtifactId: checkpoint?.id ?? null,
        };
      });

      const definition = source.copy.definition;

      const artifact =
        source.imageArtifactId === null
          ? undefined
          : await readImageArtifact(deps.db, source.imageArtifactId);

      const made: { forkId: string | null; isSourceChanged: boolean } = {
        forkId: null,
        isSourceChanged: false,
      };

      // a source that moved or was relabelled since the first lock is not the one the fork's
      // project, labels and access check came from
      const requireSameSource = (imp: Readonly<ImpRecord> | null): void => {
        if (
          imp === null ||
          imp.id !== source.id ||
          imp.project !== definition.project ||
          !isDeepStrictEqual(imp.labels, definition.labels)
        ) {
          made.isSourceChanged = true;

          throw buildSourceChangedError(
            formatImpRef({ project: definition.project, name: definition.name }),
          );
        }
      };

      const forkMemory = async (fork: HeldRecord) => {
        try {
          await deps.imps.withImp(
            sourceTarget,
            async (imp) => {
              requireSameSource(imp);

              await deps.imps.memoryFork.run(imp, fork);
            },
            { fork: { kind: 'memory', sourceID: source.id, destinationID: fork.id } },
          );
        } catch (error) {
          if (isImpNotFound(error)) {
            requireSameSource(null);
          }

          throw error;
        }
      };

      const createForkDisk = async (impId: string) => {
        made.forkId = impId;

        try {
          await deps.imps.withImp(
            sourceTarget,
            async (imp) => {
              requireSameSource(imp);

              if (input.checkpoint === undefined) {
                await withConsistentDisk(imp, 'fork', () =>
                  storage.createImpDisk(impId, { kind: 'imp', impId: imp.id }),
                );

                return;
              }

              const checkpoint = await readCheckpointOrThrow(imp, input.checkpoint);

              await storage.createImpDisk(impId, { kind: 'artifact', key: checkpoint.storageKey });
            },
            { fork: { kind: 'disk', sourceID: source.id, destinationID: impId } },
          );
        } catch (error) {
          if (isImpNotFound(error)) {
            requireSameSource(null);
          }

          throw error;
        }
      };

      try {
        const fork = await deps.imps.createImp({
          ...buildCopyInput({
            path: 'twin',
            copy: source.copy,
            given: {
              name: input.name,
              owner: input.owner ?? null,
              project: input.project === undefined ? definition.project : input.project,
              labels: input.labels ?? definition.labels,
            },
          }),
          image: {
            kind: 'absent',
            name: definition.imageName,
            digest: definition.imageDigest,
            arch: artifact?.arch ?? readHostGuestArch(),
          },
          imageArtifactId: source.imageArtifactId,

          // a fork of a checkpoint holds it, so its files stay while the fork's disk needs them
          holdArtifactIds:
            source.checkpointArtifactId === null ? [] : [source.checkpointArtifactId],
          policy: source.policy,
          ...(isMemoryFork
            ? { diskMib: Math.ceil(definition.diskBytes / (1024 * 1024)), memoryFork: forkMemory }
            : { prepareDisk: createForkDisk }),
          ...(caller !== undefined && { caller }),
          ...(input.approved !== undefined && { forkedFrom: input.approved }),
        });

        return { imp: fork, sourceId: source.id, left: source.copy.left };
      } catch (error) {
        // a memory fork's own create removes the fork it refused
        if (made.isSourceChanged && !isMemoryFork) {
          await removeRefusedFork(input.name, made.forkId);
        }

        throw error;
      }
    },
  };
}

function buildSourceChangedError(source: string) {
  return buildConflictError(
    'imp',
    source,
    `imp ${source} changed during the fork; the fork was not made`,
  );
}
