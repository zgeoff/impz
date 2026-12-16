// The key of the room that a set move's checkpoint replay holds, beside the ticket's own key for
// the room of its disk
export function toReplayHoldKey(ticketId: string): string {
  return `${ticketId}/replay`;
}
