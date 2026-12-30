import invariant from 'tiny-invariant';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import { parseCopy } from '../../core/definition/parse-copy';
import type { MoveClaims } from '../../features/moves/move-claims';
import type { MoveReceiveProgress } from '../../features/moves/move-receive-progress';
import type { ImpDatabase } from '../../platform/db/open-database';
import { updateMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { resolveImportedPolicy } from '../imp-import/resolve-imported-policy';
import type { RoomHolds } from './create-room-holds';
import { requireSetHeader } from './require-set-header';
import type { SetMoveReceiveParts } from './types';

const MIB = 1024 * 1024;

interface StagedImpDeps {
  readonly claims: Pick<MoveClaims, 'buildClaim'>;
  readonly db: ImpDatabase;
  readonly parts: SetMoveReceiveParts;
  readonly holds: RoomHolds;
}

// Checks a fetched set's header and creates the staged imp from it, with the ticket recorded in the
// insert that creates its row. Writes the undo record between the two.
export async function createStagedImp(
  deps: Readonly<StagedImpDeps>,
  row: Readonly<MoveTicketRow>,
  options: Readonly<{ progress: MoveReceiveProgress; writeUndo: () => Promise<void> }>,
): Promise<void> {
  const logger = getImpdLogger('move');
  const parts = deps.parts;

  const checked = await requireSetHeader({ db: deps.db, parts }, row, options.progress);

  const header = checked.header;
  const copy = parseCopy('same', { header });

  if ('kind' in copy) {
    throw new Error(copy.message);
  }

  const policy = copy.parts['network-policy'];

  invariant(policy);

  await options.writeUndo();

  // A restart lets go of the hold, and the create then checks the room itself: the ledger holds
  // nothing of this move any more.
  try {
    await parts.imps.createImp({
      isRoomHeld: deps.holds.isHeld(row.id),
      id: header.imp.id,
      ...buildCopyInput({ path: 'same', copy }),
      image:
        'kind' in checked.image
          ? checked.image
          : await parts.images.resolveImage(checked.image.name),
      diskMib: Math.ceil(copy.definition.diskBytes / MIB),
      policy: resolveImportedPolicy({
        mode: policy.mode,
        allow: policy.allow,
        onUnknown: (mode) => {
          logger
            .with({ imp: header.imp.name })
            .warning('unknown egress policy {egressPolicy}; imported as none', {
              egressPolicy: JSON.stringify(mode),
            });
        },
      }),
      start: false,
      claim: deps.claims.buildClaim(`arriving/${row.id}`, { name: row.name, project: row.project }),
      onInserted: (trx, created) => updateMoveTicket(trx, row.id, { imp_id: created.id }),
      holdArtifactIds: [checked.diskId],
      ...(header.warm !== null && { slot: header.warm.move.slot }),
      prepareDisk: (impId) =>
        parts.storage.createImpDisk(impId, {
          kind: 'artifact',
          key: checked.diskKey,
        }),
    });
  } finally {
    deps.holds.release(row.id);
  }
}
