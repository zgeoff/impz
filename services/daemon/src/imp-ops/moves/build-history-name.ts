// The name of a start's checkpoint history after its `ch-` prefix. The mark's history takes the
// operation's ID, the name a 9.0.0-rc seal gave its history. The seal's rebuild takes a name of its
// own, so a retention pass that picked the mark's history before its removal never reaches it.
export function buildHistoryName(operationId: string, writer: 'mark' | 'seal'): string {
  return writer === 'mark' ? operationId : `${operationId}-seal`;
}
