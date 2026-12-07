import type { ImpRecord } from '../../platform/db/list-imps';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';

// Whether a ticket's imp has been committed, is still staged, or is gone
export function readSettled(
  row: MoveTicketRow,
  imp: ImpRecord | undefined,
): 'committed' | 'staged' | 'none' {
  if (row.committed_at !== null || (imp !== undefined && imp.moveState === null)) {
    return 'committed';
  }

  return imp?.moveState === 'receiving' ? 'staged' : 'none';
}
