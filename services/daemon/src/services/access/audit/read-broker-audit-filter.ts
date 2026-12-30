import type { ImpAttributes } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { AuditedImpRef } from '../../../platform/db/list-visible-rows';
import { toImpAttributes } from '../../../platform/db/to-imp-attributes';
import { isHostManager } from '../principal/is-host-manager';
import { isImpVisible } from '../principal/is-imp-visible';

interface BrokerAuditFilterDeps {
  readonly imps: { readonly listImpRecords: () => Promise<readonly ImpRecord[]> };
}

// A list of broker requests shows the rows that the principal's grants reached when the imp sent
// them, and no filter to a host manager. A row of an unknown imp is for host managers only.
export async function readBrokerAuditFilter(
  deps: BrokerAuditFilterDeps,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
): Promise<((imp: AuditedImpRef) => boolean) | null> {
  if (isHostManager(sight.principal, sight.nowMs)) {
    return null;
  }

  const records = await deps.imps.listImpRecords();

  const live = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

  return (imp) => {
    const now = imp.id === null ? undefined : live.get(imp.id);
    const attributes = pickRecordedAttributes(imp, now);

    return attributes !== null && isImpVisible(sight.principal, attributes, 'read', sight.nowMs);
  };
}

// The imp as it was when it sent the request, or null when nobody can tell which imp that was. An
// imp keeps its name and owner for life. A row records no labels, so a live imp's labels count only
// while it is still in the project the row records.
function pickRecordedAttributes(
  imp: Readonly<AuditedImpRef>,
  live: Readonly<ImpAttributes> | undefined,
): ImpAttributes | null {
  // an imp that was gone before rows held a name has its ID in the name's place
  if (imp.id === null || imp.name === null || imp.name === imp.id) {
    return null;
  }

  return {
    id: imp.id,
    name: imp.name,
    project: imp.project,
    owner: live?.owner ?? null,
    labels: live?.project === imp.project ? live.labels : {},
  };
}
