import type { AwakeImp } from '../imp-ops/governor/types';
import { findImpHandle } from '../imps/imps/find-imp-handle';
import { getPoolChargeMib } from '../imps/imps/get-pool-charge-mib';
import { listImps } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { readVmIdentity } from '../vm/sleep/vm-identity';
import { buildImpPaths } from '../vm/storage/build-imp-paths';

// the running imps, as the RAM governor weighs them
export async function listAwakeImps(db: ImpDatabase, dataDir: string): Promise<AwakeImp[]> {
  const listed = await listImps(db);

  return listed.flatMap((imp) => {
    const handle = findImpHandle(imp);

    if (imp.state !== 'running' || handle === null) {
      return [];
    }

    const paths = buildImpPaths(dataDir, imp.id);
    const hugePages = readVmIdentity(paths)?.hugePages;

    return [
      {
        id: imp.id,
        name: imp.name,
        attributes: toImpAttributes(imp),
        handle,
        lastActiveAt: imp.lastActiveAt.getTime(),
        holdUntil: imp.holdUntil?.getTime() ?? null,
        hugePagesMib: getPoolChargeMib(imp, hugePages),
      },
    ];
  });
}
