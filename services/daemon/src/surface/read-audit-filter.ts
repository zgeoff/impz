import type { ImpAttributes } from '@impz/api';
import type { ImpService } from '../imps/imps/imp-service';
import type { Principal } from '../platform/caller/types';
import type { AuditedImpRef } from '../platform/db/list-visible-rows';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { hasAllGrant } from '../services/access/principal/has-all-grant';
import { isImpVisible } from '../services/access/principal/is-imp-visible';

// An unnamed audit list shows the rows of the imps the principal's grants reach, and no filter when
// a grant is on every imp. A destroyed imp keeps the name and project its rows recorded, which
// reaches a grant on names or projects but not one on owners or labels.
export async function readAuditFilter(
  deps: Readonly<{ imps: Pick<ImpService, 'listImpRecords'> }>,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
): Promise<((imp: AuditedImpRef) => boolean) | null> {
  if (name !== undefined || hasAllGrant(sight.principal, 'read')) {
    return null;
  }

  const records = await deps.imps.listImpRecords();

  const live = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

  return (imp) => {
    const attributes =
      (imp.id === null ? undefined : live.get(imp.id)) ?? toRecordedAttributes(imp);

    return attributes !== null && isImpVisible(sight.principal, attributes, 'read', sight.nowMs);
  };
}

function toRecordedAttributes(imp: Readonly<AuditedImpRef>): ImpAttributes | null {
  return imp.name === null
    ? null
    : { id: imp.id ?? '', name: imp.name, project: imp.project, owner: null, labels: {} };
}
