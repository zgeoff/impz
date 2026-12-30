import type { MoveHeader } from '../../features/moves/move-header';
import type { MoveReceiveProgress } from '../../features/moves/move-receive-progress';
import { checkpointsCopyPart } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { RoomHolds } from './create-room-holds';
import { readMoveHistory } from './read-move-history';
import { removeReplayLeftovers } from './remove-replay-leftovers';
import { replaySetHistory } from './replay-set-history';
import { toReplayHoldKey } from './to-replay-hold-key';
import type { SetMoveReceiveParts } from './types';

interface SetMoveReplayDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'releaseArtifact'>;
  readonly parts: Pick<SetMoveReceiveParts, 'storage'>;
  readonly holds: RoomHolds;
}

// Replays the checkpoints that a ticket's set carries onto its staged imp. The run keeps the room of
// twice the deltas that the fetch held when this process ran it, or takes the room of the deltas
// once after a restart, after it removes what a cut run left; it lets the room go when it ends.
export async function runSetMoveReplay(
  deps: Readonly<SetMoveReplayDeps>,
  row: Readonly<MoveTicketRow>,
  received: Readonly<{ progress: MoveReceiveProgress; header: MoveHeader }>,
): Promise<void> {
  if (row.checkpoints === 0) {
    return;
  }

  const history = await readMoveHistory(deps.db, received.progress.artifactIds);

  // Only the end of a replay lets the fetch's hold on the history go, so a rerun that finds it gone
  // follows a run that finished, and retention may have taken the history since.
  if (history === undefined || !(await readIsFetchHeld(deps.db, row.id, history.id))) {
    return;
  }

  const choice = checkpointsCopyPart.pick('same', received.header.checkpoints);
  const key = toReplayHoldKey(row.id);

  try {
    // a rerun frees the room of what the cut run wrote before it asks for room
    await removeReplayLeftovers(
      { db: deps.db, artifacts: deps.artifacts, storage: deps.parts.storage },
      { ticketId: row.id, impId: received.header.imp.id },
    );

    if (choice.kind === 'refuse') {
      throw new Error('This host refuses to replay the checkpoints of a moved imp.');
    }

    if (choice.value === null) {
      return;
    }

    // after a restart, the fetched deltas take their room on disk already
    if (!deps.holds.isHeld(key)) {
      await deps.holds.reserve(key, row.checkpoint_bytes);
    }

    await replaySetHistory(
      { db: deps.db, artifacts: deps.artifacts, storage: deps.parts.storage },
      {
        ticketId: row.id,
        impId: received.header.imp.id,
        history,
        checkpoints: choice.value,
      },
    );
  } finally {
    deps.holds.release(key);
  }
}

async function readIsFetchHeld(
  db: ImpDatabase,
  ticketId: string,
  artifactId: string,
): Promise<boolean> {
  const held = await db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', `set:move-receive/${ticketId}`)
    .where('artifact_id', '=', artifactId)
    .executeTakeFirst();

  return held !== undefined;
}
