import { isStagedFor } from '../../platform/db/is-staged-for';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';

// Whether a ticket's own imp has been committed, is still staged, or is gone. A commit marks the
// ticket in the transaction that commits the imp, and an imp whose mark went another way keeps its
// ticket, so an imp with the same ID that another ticket staged or committed is never this one's.
export function readSettled(
  row: MoveTicketRow,
  imp: ImpRecord | undefined,
): 'committed' | 'staged' | 'none' {
  const isOwnUnmarked = imp?.moveTicketId === row.id && imp.moveState === null;

  if (row.committed_at !== null || isOwnUnmarked) {
    return 'committed';
  }

  return isStagedFor(imp, row.id) ? 'staged' : 'none';
}
