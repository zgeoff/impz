import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { isArtifactHolder } from '../core/files/artifacts/is-artifact-holder';
import type { ArtifactHolder } from '../core/files/artifacts/types';
import type { Holder } from '../core/files/types';
import type { openTableCore } from '../core/tables/open-table-core';
import { isRefused } from '../core/tables/refused';
import type { MoveFileHolder, MoveFileHolds } from '../features/moves/move-file-holds';
import type { ImpDatabase } from '../platform/db/open-database';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';

type MoveFileCore = Pick<
  Awaited<ReturnType<typeof openTableCore>>,
  'files' | 'openHolds' | 'transact'
>;

interface OpenedMoveHolds extends MoveFileHolds {
  // the holder of every file of a ticket, a guest's memory included
  readonly buildTicketHolder: (ticket: string) => Holder & ArtifactHolder;
}

export function createMoveFileHolds(db: ImpDatabase, core: MoveFileCore): OpenedMoveHolds {
  const holds = core.openHolds('set');

  return {
    buildTicketHolder: (ticket) => {
      const holder = holds.buildHolder(`ticket/${ticket}`);

      invariant(isArtifactHolder(holder), 'Expected a compatible set holder.');

      return holder;
    },
    buildHolder: (kind, ticketId) => {
      // The existing key lets open operations and published indexes keep their holds.
      const holder = toTagged<MoveFileHolder>(holds.buildHolder(`${kind}/${ticketId}`));

      invariant(isArtifactHolder(holder), 'Expected a compatible set holder.');

      return holder;
    },
    readIsHeld: async (holder, id) => {
      const row = await db
        .selectFrom('file_holds')
        .select('artifact_id')
        .where('holder', '=', holder)
        .where('label', 'is', null)
        .$if(id !== undefined, (query) => query.where('artifact_id', '=', id ?? ''))
        .executeTakeFirst();

      return row !== undefined;
    },
    holdFiles: async (id, holder, previous) => {
      const result = await core.transact(async (trx) => {
        const refused = await core.files.holdFiles(trx, id, { holder });

        if (refused !== null) {
          return refused;
        }

        if (previous !== undefined) {
          await core.files.dropFiles(trx, { holder: previous }, id);
        }

        return null;
      });

      if (!isRefused(result)) {
        return { kind: 'held' };
      }

      const code = result.code === 'FILES_MISSING' ? 'ARTIFACT_MISSING' : 'ARTIFACT_REMOVING';

      return { kind: 'refused', refusal: { code, artifactId: id } };
    },
    dropFiles: async (holder, connection) => {
      if (connection === undefined) {
        await core.transact((trx) => core.files.dropUnlistedFiles(trx, holder, []));

        return;
      }

      await withImpSavepoint(connection, async (joined) => {
        await core.transact((trx) => core.files.dropUnlistedFiles(trx, holder, []), joined);
      });
    },
    dropUnlistedFiles: (holder, keptIDs, connection) =>
      withImpSavepoint(connection, async (joined) => {
        await core.transact((trx) => core.files.dropUnlistedFiles(trx, holder, keptIDs), joined);
      }),
  };
}
