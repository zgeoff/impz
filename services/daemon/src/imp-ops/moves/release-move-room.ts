import type { ImpDatabase } from '../../platform/db/open-database';
import type { RoomHolds } from './create-room-holds';
import { readFetchedSetHeld } from './release-fetched-set';
import { toReplayHoldKey } from './to-replay-hold-key';

// Lets go of the room that a move's receive holds for its ticket and for its checkpoints' replay.
// Releasing a room that is not held does nothing, so it may run again.
export function releaseMoveRoom(holds: RoomHolds, ticketId: string): void {
  holds.release(ticketId);
  holds.release(toReplayHoldKey(ticketId));
}

// Lets go of the room of a move's receive when it holds no fetched artifact, which a copy would
// need the room for
export async function releaseMoveRoomWithoutCopy(
  db: ImpDatabase,
  holds: RoomHolds,
  ticketId: string,
): Promise<void> {
  const held = await readFetchedSetHeld(db, ticketId);

  if (held.length === 0) {
    releaseMoveRoom(holds, ticketId);
  }
}
