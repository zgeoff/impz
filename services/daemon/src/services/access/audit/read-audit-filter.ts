import type { ImpAttributes } from '@impz/api';
import type { Principal } from '../../../api/types';
import { toImpAttributes } from '../../../core/write-imp/to-imp-attributes';
import { hasAllGrant } from '../principal/has-all-grant';
import { isImpVisible } from '../principal/is-imp-visible';
import type { AuditImps, AuditedImpRef } from './types';

// An unnamed audit list shows the rows of the imps the principal's grants reach, and no filter when
// a grant is on every imp. A removed imp is judged by what its rows recorded.
export async function readAuditFilter(
  imps: Pick<AuditImps, 'listImps'>,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
): Promise<((imp: AuditedImpRef) => boolean) | null> {
  if (name !== undefined || hasAllGrant(sight.principal, 'read')) {
    return null;
  }

  const here = await imps.listImps('all');

  const live = new Map<string, ImpAttributes>(here.map((imp) => [imp.id, toImpAttributes(imp)]));

  return (imp) => {
    const attributes =
      (imp.id === null ? undefined : live.get(imp.id)) ?? toRecordedAttributes(imp);

    return attributes !== null && isImpVisible(sight.principal, attributes, 'read', sight.nowMs);
  };
}

function toRecordedAttributes(imp: Readonly<AuditedImpRef>): ImpAttributes | null {
  return imp.name === null
    ? null
    : {
        id: imp.id ?? '',
        name: imp.name,
        project: imp.project,
        owner: imp.owner,
        labels: imp.labels,
      };
}
