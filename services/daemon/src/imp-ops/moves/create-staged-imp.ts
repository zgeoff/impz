import invariant from 'tiny-invariant';
import { toCreateParams } from '../../core/create/to-create-params';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import { parseCopy } from '../../core/definition/parse-copy';
import { logUnkeptGrants } from '../../features/moves/log-unkept-grants';
import type { MoveClaims } from '../../features/moves/move-claims';
import { writeStagedGrants } from '../../features/moves/write-staged-grants';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { updateMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { readStagedImp } from '../../platform/db/read-staged-imp';
import { resolveImportedPolicy } from '../../platform/db/resolve-imported-policy';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SkippedGrant } from '../../services/secrets-and-grants/grants/types';
import type { RoomHolds } from './create-room-holds';
import type { MoveReceiveProgress } from './move-receive-progress';
import { requireSetHeader } from './require-set-header';
import type { SetMoveReceiveParts } from './types';

const MIB = 1024 * 1024;

interface StagedImpDeps {
  readonly claims: Pick<MoveClaims, 'buildClaim' | 'buildToken'>;
  readonly db: ImpDatabase;
  readonly parts: SetMoveReceiveParts;
  readonly holds: RoomHolds;
}

// Checks a fetched set's header and creates the staged imp from it, with its grants and the ticket
// recorded in the insert that creates its row. Writes the undo record between the two. It keeps the
// staged imp that an earlier run of the step made.
export async function createStagedImp(
  deps: Readonly<StagedImpDeps>,
  row: Readonly<MoveTicketRow>,
  options: Readonly<{ progress: MoveReceiveProgress; writeUndo: () => Promise<void> }>,
): Promise<void> {
  const logger = getImpdLogger('move');
  const parts = deps.parts;

  const isStaged = await waitForStagedImp(deps, row.id);

  if (isStaged) {
    return;
  }

  const checked = await requireSetHeader({ db: deps.db, parts }, row, options.progress);

  const header = checked.header;
  const copy = parseCopy('same', { header });

  if ('kind' in copy) {
    throw new Error(copy.message);
  }

  const definition = copy.definition;
  const policy = copy.parts['network-policy'];

  invariant(policy);

  await options.writeUndo();

  const staged: { unkept: readonly SkippedGrant[] } = { unkept: [] };

  const input = {
    ...buildCopyInput({ path: 'same', copy }),
    id: header.imp.id,

    // the imp keeps the name and digest that it came with, whatever this host calls the image
    image: {
      kind: 'absent' as const,
      name: definition.imageName,
      digest: definition.imageDigest,
      arch: header.image.arch,
    },
    imageArtifactId: checked.imageArtifactId,
    diskFiles: { id: checked.diskId, diskBytes: Math.ceil(definition.diskBytes / MIB) * MIB },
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
    claim: deps.claims.buildClaim(`arriving/${row.id}`, { name: row.name, project: row.project }),
    onInserted: async (trx: ImpTransaction, created: ImpRecord) => {
      await updateMoveTicket(trx, row.id, { imp_id: created.id });

      staged.unkept = await writeStagedGrants(
        { grants: parts.grants, token: deps.claims.buildToken(`arriving/${row.id}`) },
        trx,
        header.imp,
        row,
      );
    },
    ...(header.warm !== null && { slot: header.warm.move.slot, slotReservationId: row.id }),
  };

  // A restart lets go of the hold, and the create then checks the room itself: the ledger holds
  // nothing of this move any more.
  try {
    await parts.creates.runCreate({
      params: toCreateParams({
        name: definition.name,
        project: definition.project,
        labels: definition.labels,
      }),
      principal: null,
      start: 'stopped',
      readInput: () => Promise.resolve({ ...input, isRoomHeld: deps.holds.isHeld(row.id) }),
    });
  } finally {
    deps.holds.release(row.id);
  }

  logUnkeptGrants(header.imp.name, staged.unkept);
}

// Whether the ticket has its staged imp. After a restart, impd finishes the create that the restart
// cut, or removes its imp, under the imp's turn, so this waits for that turn.
async function waitForStagedImp(deps: Readonly<StagedImpDeps>, ticketId: string): Promise<boolean> {
  const own = await readStagedImp(deps.db, ticketId);

  if (own === undefined) {
    return false;
  }

  const staged = await deps.parts.imps.withImpId(own.id, (imp) => Promise.resolve(imp), {
    token: deps.claims.buildToken(`arriving/${ticketId}`),
  });

  if (staged === undefined) {
    return false;
  }

  invariant(staged.state === 'stopped', `the create of the staged imp ${own.id} has not ended`);

  return true;
}
