import type { ImpService } from '../imps/imps/imp-service';
import type { Principal } from '../platform/caller/types';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { isImpVisible } from '../services/access/principal/is-imp-visible';

// What a list of an imp's memberships may show the principal: whether it may see the imp with a
// given ID. A list holds an imp, not a name, because imps in different projects share a name.
export async function readImpSight(
  imps: Pick<ImpService, 'listImpRecords'>,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<(impId: string) => boolean> {
  const records = await imps.listImpRecords();

  const visible = new Set(
    records
      .filter((record) => isImpVisible(principal, toImpAttributes(record), 'read', nowMs))
      .map((record) => record.id),
  );

  return (impId) => visible.has(impId);
}
