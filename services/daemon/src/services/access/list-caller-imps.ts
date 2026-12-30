import type { Imp } from '@impz/api';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { isImpVisible } from './principal/is-imp-visible';

export interface ImpLists {
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<Imp[]>;
  readonly listImpRecords: () => Promise<ImpRecord[]>;
}

interface Sight {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
}

export async function listCallerImps(
  imps: ImpLists,
  sight: Readonly<Sight>,
  builders = true,
): Promise<Imp[]> {
  const canRead = (imp: ImpRecord) =>
    isImpVisible(sight.principal, toImpAttributes(imp), 'read', sight.nowMs);

  const listed = await imps.listImps((imp) => (builders || imp.kind !== 'builder') && canRead(imp));

  // read after the list, so an imp that was destroyed since has no record and drops out
  const records = await imps.listImpRecords();

  const readable = new Set(
    records
      .filter((record) => record.claim?.isHidden !== true && canRead(record))
      .map((record) => record.id),
  );

  return listed.filter((imp) => readable.has(imp.id));
}
