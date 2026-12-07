import type { CheckedTicket } from '../../imp-ops/moves/require-move-ticket';
import type { AuditedImp } from '../../platform/audit/api-audit';

// the imp the ticket names, read before the step ran
export function toTicketImp(checked: Readonly<CheckedTicket> | null): AuditedImp | null {
  return checked === null
    ? null
    : { id: checked.row.imp_id, project: checked.row.project, name: checked.row.name };
}
