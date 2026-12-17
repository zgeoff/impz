import type { RoomHolds } from './create-room-holds';
import { toReplayHoldKey } from './to-replay-hold-key';

// Lets go of the room that a move's receive holds for its ticket and for its checkpoints' replay.
// Releasing a room that is not held does nothing, so it may run again.
export function releaseMoveRoom(holds: RoomHolds, ticketId: string): void {
  holds.release(ticketId);
  holds.release(toReplayHoldKey(ticketId));
}
