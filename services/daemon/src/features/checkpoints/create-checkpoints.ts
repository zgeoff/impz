import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { toApiCheckpoint } from '../../api/to-api-checkpoint';
import type { ApiPart, Handlers, PartCaller } from '../../api/types';
import type { Hold, Holder } from '../../core/files/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, ImpID, Trx } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import {
  appendCheckpointEvent,
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpoint,
  readCheckpointById,
  readCheckpointDetails,
  readPinHolders,
  toApiCheckpointDetail,
  toApiKeptCheckpoint,
} from './checkpoint-record';
import type { CheckpointRecord } from './checkpoint-record';
import { CHECKPOINT_ID_PREFIX, pickCheckpointRefusal } from './pick-checkpoint-refusal';
import { pickRestoreRefusal } from './pick-restore-refusal';
import type { Caller, CheckpointDeps, HeldImp } from './types';

type Procedures = Handlers<'checkpoints'>['checkpoints'];

interface Checkpoints extends ApiPart {
  readonly name: 'checkpoints';
  readonly procedures: Handlers<'checkpoints'>;
}

export function createCheckpoints(deps: CheckpointDeps): Checkpoints {
  const runRetention = async (name: string): Promise<void> => {
    try {
      await deps.runRetention();
    } catch (error) {
      deps.buildLog(name).warn('retention could not remove the files of a checkpoint: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  const withCheckpoint = <T>(
    call: Caller,
    ref: string,
    work: (checkpoint: CheckpointRecord, held: HeldImp) => Promise<T | Refused>,
  ): Promise<T | Refused> =>
    deps.withImp(call, async (held) => {
      const checkpoint = await readCheckpoint(deps.db, call.impID, ref);

      return checkpoint === undefined ? buildMissing(ref) : work(checkpoint, held);
    });

  const writeChecked = (
    call: Caller,
    write: (trx: Trx) => Promise<Refused | null>,
  ): Promise<Record<string, never> | Refused> =>
    deps.transact(async (trx) => {
      const imp = await deps.writeImp(trx, { id: call.impID, by: call.by }, {});

      if (isRefused(imp)) {
        return imp;
      }

      const refused = await write(trx);

      return refused ?? {};
    });

  const dropPins = async (trx: Trx, id: string, holders: readonly string[]): Promise<void> => {
    for (const holder of holders) {
      await deps.files.dropFiles(trx, { holder: toTagged<Holder>(holder) }, toTagged<FilesID>(id));
    }
  };

  const createCheckpoint: Procedures['create'] = (input, call) =>
    deps.withImp(call, async (held) => {
      const imp = held.imp;
      const label = input.label;

      // in the turn, so two creates never both pass at the limit
      const existing = await listCheckpoints(deps.db, call.impID);

      const refusal = pickCheckpointRefusal(imp, label, existing, deps.limits);

      if (refusal !== null) {
        return refusal;
      }

      const id = toTagged<FilesID>(
        `${CHECKPOINT_ID_PREFIX}${Bun.randomUUIDv7('hex', deps.nowMs())}`,
      );

      const started = performance.now();

      await held.capture({ id, holds: buildImpHolds(call.impID, label) });

      const checkpoint = await readCheckpointById(deps.db, id);

      invariant(checkpoint, `Capture ${id} succeeded without a checkpoint.`);

      deps.buildLog(imp.name).info('checkpoint {id} in {durationMs}ms', {
        id,
        durationMs: Math.round(performance.now() - started),
      });

      return toApiCheckpoint(checkpoint);
    });

  const restoreCheckpoint: Procedures['restore'] = (input, call) =>
    withCheckpoint(call, input.checkpoint, async (checkpoint, held) => {
      const refusal = pickRestoreRefusal(held.imp);

      if (refusal !== null) {
        return refusal;
      }

      const state = await deps.readDiskState(checkpoint.storageKey);

      if (state === 'missing') {
        return buildRefused(
          'FILES_MISSING',
          `Checkpoint ${checkpoint.id} has no disk to restore. Remove it, or restore another one.`,
        );
      }

      if (state === 'unreadable') {
        throw new ImpdError('INTERNAL_SERVER_ERROR', {
          message: `Could not read the disk of checkpoint ${checkpoint.id}.`,
        });
      }

      await deps.requireRoom();
      await held.restore(checkpoint);

      // still in the turn, so it shows the imp as the restore left it
      return call.showImp(call.impID);
    });

  const removeCheckpoint: Procedures['remove'] = async (input, call) => {
    // The turn keeps a restore from losing the files that it reads.
    const removed = await withCheckpoint(call, input.checkpoint, (checkpoint) =>
      writeChecked(call, async (trx) => {
        const hold = { holder: buildImpHolder(call.impID) };

        await deps.files.dropFiles(trx, hold, toTagged<FilesID>(checkpoint.id));

        await deps.writeLegacy(trx, (db, atMs) =>
          appendCheckpointEvent(db, atMs, 'CheckpointRemoved', checkpoint),
        );

        return null;
      }),
    );

    if (!isRefused(removed)) {
      await runRetention(call.imp.name);
    }

    return removed;
  };

  const pinCheckpoint: Procedures['pin'] = (input, call) =>
    withCheckpoint(call, input.checkpoint, (checkpoint) =>
      writeChecked(call, async (trx) => {
        const hold = { holder: buildPinHolder(call.caller.principal) };

        const refused = await deps.files.holdFiles(trx, toTagged<FilesID>(checkpoint.id), hold);

        return refused === null ? null : buildMissing(input.checkpoint);
      }),
    );

  const unpinCheckpoint: Procedures['unpin'] = (input, call) =>
    withCheckpoint(call, input.checkpoint, (checkpoint) =>
      writeChecked(call, async (trx) => {
        const caller = call.caller;

        const holders = caller.access.isHostManager(deps.nowMs())
          ? await readPinHolders(deps.readQueries(trx), checkpoint.id)
          : [buildPinHolder(caller.principal)];

        await dropPins(trx, checkpoint.id, holders);

        return null;
      }),
    );

  const unpinKept: Procedures['unpinKept'] = async (input, call) => {
    const id = input.checkpoint;

    const unpinned = await deps.transact(async (trx) => {
      const denied = await call.by(trx);

      if (denied !== null) {
        return denied;
      }

      const queries = deps.readQueries(trx);

      const kept = await listKeptCheckpoints(queries, null);

      if (!kept.some((detail) => detail.checkpoint.id === id)) {
        return buildMissing(id);
      }

      const holders = await readPinHolders(queries, id);

      await dropPins(trx, id, holders);

      return {};
    });

    if (!isRefused(unpinned)) {
      await runRetention(id);
    }

    return unpinned;
  };

  return {
    name: 'checkpoints',
    procedures: {
      checkpoints: {
        create: createCheckpoint,
        restore: restoreCheckpoint,
        remove: removeCheckpoint,
        pin: pinCheckpoint,
        unpin: unpinCheckpoint,
        unpinKept,
        list: async (_input, call) => {
          const checkpoints = await listCheckpoints(deps.db, call.impID);

          return checkpoints.map((checkpoint) => toApiCheckpoint(checkpoint));
        },
        listDetails: async (_input, call) => {
          const checkpoints = await listCheckpoints(deps.db, call.impID);
          const details = await readCheckpointDetails(deps.db, checkpoints);

          return details.map((detail) => toApiCheckpointDetail(detail));
        },
        listKept: async () => {
          const kept = await listKeptCheckpoints(deps.db, null);

          return kept.map((detail) => toApiKeptCheckpoint(detail));
        },
      },
    },
  };
}

// An imp call takes a NOT_FOUND without data for its missing imp, so this names the checkpoint.
function buildMissing(ref: string): Refused {
  return buildRefused('NOT_FOUND', `checkpoint ${ref} not found`, {
    kind: 'checkpoint',
    name: ref,
  });
}

function buildImpHolds(impID: ImpID, label: string | undefined): readonly Hold[] {
  const holder = buildImpHolder(impID);

  return label === undefined ? [{ holder }] : [{ holder }, { holder, label }];
}

function buildImpHolder(impID: ImpID): Holder {
  return toTagged<Holder>(`imp:${impID}`);
}

function buildPinHolder(principal: PartCaller['principal']): Holder {
  return toTagged<Holder>(`pin:${principal.kind}:${principal.display}`);
}
