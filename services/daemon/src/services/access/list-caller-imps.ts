import type { Imp } from '@impz/api';
import type { LiveCredential } from '../../api/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { isImpVisible } from './principal/is-imp-visible';
import type { ImpLists } from './types';

export async function listCallerImps(
  imps: ImpLists,
  sight: Readonly<LiveCredential>,
): Promise<Imp[]> {
  const canRead = (imp: ImpRecord) =>
    isImpVisible(sight.principal, toImpAttributes(imp), 'read', sight.nowMs);

  const listed = await imps.listImps(canRead);
  const views = await imps.readViews(listed);

  // read after the views, so an imp that was destroyed since has no record and drops out
  const records = await imps.listImpRecords();

  const readable = new Set(
    records
      .filter((record) => record.claim?.isHidden !== true && canRead(record))
      .map((record) => record.id),
  );

  return views.filter((imp) => readable.has(imp.id));
}
