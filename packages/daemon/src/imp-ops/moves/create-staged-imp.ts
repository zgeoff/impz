import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { resolveImportedPolicy } from '../imp-import/resolve-imported-policy';
import type { RoomHolds } from './create-room-holds';
import type { MoveReceiveProgress } from './move-receive-progress';
import { requireSetHeader } from './require-set-header';
import type { SetMoveReceiveParts } from './types';

const MIB = 1024 * 1024;

interface StagedImpDeps {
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

  await options.writeUndo();

  const header = checked.header;

  const skippedCount =
    header.imp.grants.length + header.imp.filteredGrants.length + header.imp.scopedGrants.length;

  if (skippedCount > 0) {
    logger
      .with({ imp: header.imp.name })
      .warning('grants do not travel in a move over a set; skipped {count} grant(s)', {
        count: skippedCount,
      });
  }

  // A restart lets go of the hold, and the create then checks the room itself: the ledger holds
  // nothing of this move any more.
  try {
    await parts.imps.createImp({
      isRoomHeld: deps.holds.isHeld(row.id),
      id: header.imp.id,
      name: header.imp.name,
      image:
        'kind' in checked.image
          ? checked.image
          : await parts.images.resolveImage(checked.image.name),
      ...(header.imp.clonedDigest !== undefined && {
        imageDigest: header.imp.clonedDigest,
      }),
      vcpus: header.imp.vcpus,
      memoryMib: header.imp.memoryMib,
      maxMemoryMib: header.imp.maxMemoryMib,
      httpPort: header.imp.httpPort,
      diskMib: Math.ceil(header.imp.diskBytes / MIB),
      policy: resolveImportedPolicy({
        mode: header.imp.egress.mode,
        allow: header.imp.egress.allow,
        onUnknown: (mode) => {
          logger
            .with({ imp: header.imp.name })
            .warning('unknown egress policy {egressPolicy}; imported as none', {
              egressPolicy: JSON.stringify(mode),
            });
        },
      }),
      cpuLimit: header.imp.cpu.limit,
      cpuWeight: header.imp.cpu.weight,
      start: false,
      moveTicketId: row.id,
      holdArtifactIds: [checked.diskId],
      ...(header.warm !== null && { slot: header.warm.move.slot }),
      ...(header.imp.owner !== undefined && {
        owner: header.imp.owner,
      }),
      ...(header.imp.project !== undefined && {
        project: header.imp.project,
      }),
      ...(header.imp.labels !== undefined && {
        labels: header.imp.labels,
      }),
      isIdentityResetPending: header.imp.isIdentityResetPending,
      isDiskGrowPending: header.imp.isDiskGrowPending,
      isBackedUp: header.imp.isBackedUp,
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
