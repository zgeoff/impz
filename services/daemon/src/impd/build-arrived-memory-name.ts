// The name that the memory of a ticket's imp is stored under, so a second try finds the first one's
export function buildArrivedMemoryName(ticket: string): string {
  return `move-${ticket}`;
}
