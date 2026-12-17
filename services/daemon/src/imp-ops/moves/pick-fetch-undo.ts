export interface FetchUndo {
  // let the room go before the abort wait, which never ends for a sender that stays down
  readonly isRoomFreedFirst: boolean;
  readonly isAbortAsked: boolean;
  readonly isCopyReleased: boolean;
}

// Before the `accept`, the sender is asked to abort, and a held copy and its room stay until it
// answers. After a possible `accept`, the copy may be the only one, so it stays.
export function pickFetchUndo(
  read: Readonly<{ mayHaveAccepted: boolean; isCopyHeld: boolean; hasTicket: boolean }>,
): FetchUndo {
  const isBeforeAccept = !read.mayHaveAccepted;

  return {
    isRoomFreedFirst: isBeforeAccept && !read.isCopyHeld,
    isAbortAsked: isBeforeAccept && read.hasTicket,
    isCopyReleased: isBeforeAccept,
  };
}
