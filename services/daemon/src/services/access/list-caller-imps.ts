import type { Imp } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import type { LiveCredential } from '../../platform/db/types';
import { isImpVisible } from './principal/is-imp-visible';
import type { ImpLists } from './types';

export async function listCallerImps(
  imps: ImpLists,
  sight: Readonly<LiveCredential>,
): Promise<Imp[]> {
  const canRead = (imp: ImpRecord) =>
    isImpVisible(sight.principal, toImpAttributes(imp), 'read', sight.nowMs);

  const listed = await imps.listImps(canRead);

  // read after the list, so an imp that was destroyed since has no record and drops out
  const records = await imps.listImpRecords();

  const readable = new Set(
    records
      .filter((record) => record.claim?.isHidden !== true && canRead(record))
      .map((record) => record.id),
  );

  return listed.filter((imp) => readable.has(imp.id));
}
