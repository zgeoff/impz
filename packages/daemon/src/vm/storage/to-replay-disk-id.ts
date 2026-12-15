// The ID of the working disk on which a set move's receiver replays the checkpoints of its ticket.
// It names no imp, so neither the imp's disk nor another ticket's replay shares it.
export function toReplayDiskId(ticketId: string): string {
  return `replay-${ticketId}`;
}
