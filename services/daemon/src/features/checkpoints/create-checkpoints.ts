import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { toApiCheckpoint } from '../../api/to-api-checkpoint';
import type { Handlers, PartCaller } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Trx } from '../../core/tables/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildImpHolder } from './build-imp-holder';
import {
  appendCheckpointEvent,
  listCheckpoints,
  listKeptCheckpoints,
  readCheckpoint,
  readCheckpointById,
  readCheckpointDetails,
  toApiCheckpointDetail,
  toApiKeptCheckpoint,
} from './checkpoint-record';
import type { CheckpointRecord } from './checkpoint-record';
import { createCheckpointUpkeep } from './create-checkpoint-upkeep';
import { CHECKPOINT_ID_PREFIX, pickCheckpointRefusal } from './pick-checkpoint-refusal';
import { pickRestoreRefusal } from './pick-restore-refusal';
import type { Caller, CheckpointDeps, HeldImp } from './types';

type Procedures = Handlers<'checkpoints'>['checkpoints'];

const UPKEEP_INTERVAL_MS = 10 * 60_000;

export function createCheckpoints(deps: CheckpointDeps) {
  const upkeep = createCheckpointUpkeep(deps);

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

  const takeCheckpoint = (call: Caller, label: string | undefined) =>
    deps.withImp(call, async (held) => {
      const imp = held.imp;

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

      const cancelled = await held.capture({
        id,
        hold: { holder: buildImpHolder(call.impID), ...(label !== undefined && { label }) },
      });

      if (cancelled !== null) {
        return cancelled;
      }

      const checkpoint = await readCheckpointById(deps.db, id);

      invariant(checkpoint, `Capture ${id} succeeded without a checkpoint.`);

      deps.buildLog(imp.name).info('checkpoint {id} in {durationMs}ms', {
        id,
        durationMs: Math.round(performance.now() - started),
      });

      return toApiCheckpoint(checkpoint);
    });

  const createCheckpoint: Procedures['create'] = async (input, call) => {
    const begun = await deps.begin(call.caller.principal.id, () =>
      takeCheckpoint(call, input.label),
    );

    return call.answer(begun, (checkpoint) => Promise.resolve(checkpoint));
  };

  const goBack = (call: Caller, ref: string) =>
    withCheckpoint(call, ref, async (checkpoint, held) => {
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

      return held.restore(checkpoint);
    });

  const restoreCheckpoint: Procedures['restore'] = async (input, call) => {
    const begun = await deps.begin(call.caller.principal.id, () => goBack(call, input.checkpoint));

    return call.answer(begun, () => call.showImp(call.impID));
  };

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

    if (isRefused(removed)) {
      return removed;
    }

    await runRetention(call.imp.name);

    return { operationID: null, state: 'succeeded', result: null, error: null };
  };

  const pinCheckpoint: Procedures['pin'] = (input, call) =>
    withCheckpoint(call, input.checkpoint, (checkpoint) =>
      writeChecked(call, async (trx) => {
        const caller = toPinCaller(call.caller.principal);

        const refused = await deps.pins.writePin(trx, caller, checkpoint);

        return refused === null ? null : buildMissing(input.checkpoint);
      }),
    );

  const unpinCheckpoint: Procedures['unpin'] = (input, call) =>
    withCheckpoint(call, input.checkpoint, (checkpoint) =>
      writeChecked(call, async (trx) => {
        const caller = call.caller;

        const pinnedBy = caller.access.isHostManager(deps.nowMs())
          ? null
          : toPinCaller(caller.principal);

        await deps.pins.dropPins(trx, checkpoint.id, pinnedBy);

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

      const kept = await listKeptCheckpoints(deps.readQueries(trx), [id]);

      const dropped = kept.length === 0 ? 0 : await deps.pins.dropPins(trx, id, null);

      return dropped === 0 ? buildMissing(id) : {};
    });

    if (!isRefused(unpinned)) {
      await runRetention(id);
    }

    return unpinned;
  };

  const procedures: Handlers<'checkpoints'> = {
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
        const pinned = await deps.pins.listPinnedIDs();
        const details = await readCheckpointDetails(deps.db, checkpoints, pinned);

        return details.map((detail) => toApiCheckpointDetail(detail));
      },
      listKept: async () => {
        const pinned = await deps.pins.listPinnedIDs();
        const kept = await listKeptCheckpoints(deps.db, [...pinned]);

        return kept.map((detail) => toApiKeptCheckpoint(detail));
      },
    },
  };

  return {
    name: 'checkpoints' as const,
    procedures,
    listWarnings: upkeep.listWarnings,
    afterImps: upkeep.runUpkeep,
    loops: [{ name: 'checkpoint-files', everyMs: UPKEEP_INTERVAL_MS, run: upkeep.runUpkeep }],
  };
}

// An imp call takes a NOT_FOUND without data for its missing imp, so this names the checkpoint.
function buildMissing(ref: string): Refused {
  return buildRefused('NOT_FOUND', `checkpoint ${ref} not found`, {
    kind: 'checkpoint',
    name: ref,
  });
}

function toPinCaller(principal: PartCaller['principal']): string {
  return `${principal.kind}:${principal.display}`;
}
