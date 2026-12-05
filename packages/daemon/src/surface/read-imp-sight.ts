import type { ImpService } from '../imps/imps/imp-service';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildUnknownImp } from '../platform/principal/build-unknown-imp';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';

// What a list of imp names may show the principal: a name is visible when every imp of that name
// is, so a name that an imp the principal may not see shares stays hidden, and a name with no imp is
// checked as an imp in no project.
export async function readImpSight(
  imps: Pick<ImpService, 'listImpRecords'>,
  principal: Readonly<Principal>,
  now: number,
): Promise<(name: string) => boolean> {
  const records = await imps.listImpRecords();

  return (name) => {
    const named = records.filter((record) => record.name === name);

    const candidates =
      named.length === 0 ? [buildUnknownImp(name)] : named.map((record) => toImpAttributes(record));

    return candidates.every((imp) => isImpVisible(principal, imp, 'read', now));
  };
}
