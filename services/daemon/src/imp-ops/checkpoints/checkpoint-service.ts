import { isDeepStrictEqual } from 'node:util';
import { formatImpRef } from '@impz/api';
import type { Checkpoint, CheckpointDetail, Imp, KeptCheckpoint, PrincipalId } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import { exportTwin } from '../../core/definition/export-twin';
import type { Left } from '../../core/definition/types';
import type { HeldRecord } from '../../core/turns/types';
import type { ImpCheckpointHooks, StartRestore } from '../../imps/imps/imp-service';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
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
import { readImageArtifact } from '../../platform/db/create-image';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readEgressPolicy } from '../../platform/db/read-egress-policy';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import type { LiveGuard } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildConflictError,
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { requireImpChange } from '../../services/access/principal/require-imp-change';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import type { ImpOpsConfig } from '../imp-ops-config';
import { isImpNotFound } from './is-imp-not-found';
import { pickCheckpointBudgetRefusal } from './pick-checkpoint-budget-refusal';

export { captureHooks } from './create-checkpoint-artifact';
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
  readonly startRestore: StartRestore;
  readonly captureCheckpoint: (
    imp: HeldRecord,
    label: string | undefined,
    caller?: PrincipalId,
  ) => Promise<Checkpoint>;
  readonly storage: Pick<StorageBackend, 'readPartState' | 'createImpDisk'>;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact'>;

  // runs the retention reconciler and waits for its pass to end
  readonly readRetention: () => () => Promise<void>;
  readonly holdServicePorts: ((id: string, hold: DisposableStack) => Promise<ServicePorts>) | null;
  readonly withForkDisk: (imp: HeldRecord, copy: () => Promise<void>) => Promise<void>;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom'>;
}

/* @internal */
export function isValidCheckpointLabel(label: string): boolean {
  return label !== 'sleep' && !label.startsWith(CHECKPOINT_ID_PREFIX);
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

        const state = await storage.readPartState(checkpoint.storageKey, 'disk');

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

    forkImp: async (input) => {
      const { caller, ...sourceTarget } = input.source;
      const reference = formatImpTarget(sourceTarget);
      const isMemoryFork = input.memory === true;

      using servicePortsHold = new DisposableStack();

      if (isMemoryFork && input.checkpoint !== undefined) {
        throw new ImpdError('BAD_REQUEST', {
          message: 'a memory fork copies a running imp; it takes no checkpoint',
        });
      }

      const checkedSource: ImpTarget = {
        ...input.source,
        checkHeld: (live, imp) => {
          input.source.checkHeld?.(live, imp);

          requireImpChange(live, {
            current: toImpAttributes(imp),
            becomes: null,
            reference,
            scope: 'manage',
            forksOrMoves: true,
          });
        },
      };

      const source = await deps.imps.withImp(checkedSource, async (imp) => {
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

        const copiedSource =
          checkpoint === null && deps.holdServicePorts !== null
            ? { ...imp, servicePorts: await deps.holdServicePorts(imp.id, servicePortsHold) }
            : imp;

        // refused before the fork's row exists
        if (isMemoryFork) {
          await deps.imps.memoryFork.require(imp);
        }

        return {
          id: imp.id,
          place: toImpAttributes(imp),
          copy: await exportTwin(deps.db, copiedSource, policy),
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

      let approvedSource = source.place;

      // The copy must still read the source that the write approved.
      const requireSameSource = (imp: Readonly<ImpRecord> | null): void => {
        if (imp === null || !isDeepStrictEqual(toImpAttributes(imp), approvedSource)) {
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
        } finally {
          servicePortsHold.dispose();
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
                await deps.withForkDisk(imp, () =>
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
        } finally {
          servicePortsHold.dispose();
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
          policy: source.copy.parts['network-policy'],
          ...(isMemoryFork
            ? { diskMib: Math.ceil(definition.diskBytes / (1024 * 1024)), memoryFork: forkMemory }
            : { prepareDisk: createForkDisk }),
          ...(caller !== undefined && {
            caller,
            checkForkSource: async (trx, live) => {
              const current = await readImpById(trx, source.id);

              if (
                current === undefined ||
                current.moveState === 'receiving' ||
                current.moveState === 'moved'
              ) {
                throw buildNotFoundError('imp', reference);
              }

              const place = toImpAttributes(current);

              requireImpChange(live, {
                current: place,
                becomes: null,
                reference,
                scope: 'manage',
                forksOrMoves: true,
              });

              if (
                place.project !== definition.project ||
                !isDeepStrictEqual(place.labels, definition.labels)
              ) {
                throw buildSourceChangedError(reference);
              }

              approvedSource = place;
            },
          }),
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
