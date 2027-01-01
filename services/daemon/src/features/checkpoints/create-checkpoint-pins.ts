import { toTagged } from '@zgeoff/std';
import type { Files, Holder } from '../../core/files/types';
import type { MoveOmission } from '../../core/life/stop/types';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { FilesID, ImpID, Trx } from '../../core/tables/types';
import { listCheckpoints } from './checkpoint-record';
import { PIN_HOLDER_PREFIX } from './constants';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import type { CheckpointStore } from './types';

interface CheckpointPinsDeps {
  readonly openTables: OpenTables<Rows['own']>;
  readonly files: Pick<Files, 'holdFiles' | 'dropFiles'>;
  readonly store: Pick<CheckpointStore, 'listHeld'>;
}

export type CheckpointPins = ReturnType<typeof createCheckpointPins>;

// Each pin is a row, which says who pinned the checkpoint, and a hold, which keeps its files.
export function createCheckpointPins(deps: CheckpointPinsDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  return {
    listPinnedIDs: async (): Promise<ReadonlySet<string>> => {
      const rows = await tables.select().from('checkpoint_pins').list();

      return new Set(rows.map((row) => row.filesID));
    },

    // A pin names a caller of this host, so a move leaves it behind. The row names one imp, and
    // other imps can hold the checkpoint too.
    readMoveOmission: async (id: string): Promise<MoveOmission | null> => {
      const held = await listCheckpoints(deps.store, id);

      const heldIDs = new Set(held.map((checkpoint) => checkpoint.id));

      const rows = await tables.select().from('checkpoint_pins').list();

      const count = rows.filter((row) => row.impID === id || heldIDs.has(row.filesID)).length;

      return count === 0 ? null : { count, what: 'checkpoint pin(s)' };
    },

    writePin: async (
      trx: Trx,
      caller: string,
      checkpoint: Readonly<{ id: string; impId: string }>,
    ): Promise<Refused | null> => {
      const hold = { holder: buildPinHolder(caller) };

      const refused = await deps.files.holdFiles(trx, toTagged<FilesID>(checkpoint.id), hold);

      if (refused === null) {
        await tables.put(trx, 'checkpoint_pins', {
          caller,
          filesID: checkpoint.id,
          impID: toTagged<ImpID>(checkpoint.impId),
        });
      }

      return refused;
    },

    // Drops the pin of the caller, or every pin of the checkpoint for a caller of null. It returns
    // how many it dropped.
    dropPins: async (trx: Trx, id: string, caller: string | null): Promise<number> => {
      const rows = await tables
        .select(trx)
        .from('checkpoint_pins')
        .where('filesID', '=', id)
        .list();

      const dropped = rows.filter((row) => caller === null || row.caller === caller);

      for (const row of dropped) {
        const hold = { holder: buildPinHolder(row.caller) };

        await deps.files.dropFiles(trx, hold, toTagged<FilesID>(id));
        await tables.remove(trx, 'checkpoint_pins', { caller: row.caller, filesID: id });
      }

      return dropped.length;
    },
  };
}

function buildPinHolder(caller: string): Holder {
  return toTagged<Holder>(`${PIN_HOLDER_PREFIX}${caller}`);
}
