import { formatHostLabel } from '@impz/api';
import type { Imp as ImpView } from '@impz/api';
import type { BaseViewDeps, SeenImp } from './types';

const MIB = 1024 * 1024;

// The view of an imp before impd adds what depends on its caller.
export function createBaseViews(deps: BaseViewDeps) {
  // The fields that the imp's own row holds. The rest say how the imp is now, which a caller who
  // lost sight of it since may not read.
  const showCore = (imp: SeenImp, atMs: number): ImpView => ({
    id: imp.id,
    name: imp.name,
    image: imp.imageName,
    state: imp.state,
    kind: imp.kind,
    vcpus: imp.vcpus,
    memoryMib: imp.memoryMib,
    diskMib: Math.ceil(imp.diskBytes / MIB),
    ip: imp.ip,
    slot: imp.slot,
    port: deps.findPort(imp.slot),
    httpPort: imp.httpPort,
    url: deps.formatLocalURL(formatHostLabel(imp)),
    createdAt: new Date(imp.createdAtMs),
    lastActiveAt: new Date(imp.lastActiveAtMs),
    ...(imp.project !== null && { project: imp.project }),
    ...(Object.keys(imp.labels).length > 0 && { labels: imp.labels }),
    ...(imp.owner !== null && { owner: imp.owner }),
    ...(imp.maxMemoryMib > imp.memoryMib && { maxMemoryMib: imp.maxMemoryMib }),
    ...(imp.lastRequestAtMs !== null && { lastRequestAt: new Date(imp.lastRequestAtMs) }),
    ...(imp.sleptAtMs !== null && { sleptAt: new Date(imp.sleptAtMs) }),
    ...(!imp.isBackedUp && { backup: false }),
    ...(imp.awakeUntilMs !== null &&
      imp.awakeUntilMs > atMs && { holdUntil: new Date(imp.awakeUntilMs) }),
    ...(imp.error !== null && { error: imp.error }),
    cpu: { limit: imp.cpuLimit, weight: imp.cpuWeight },
    resources: { wakeCount: imp.wakes, awakeMs: imp.awakeMs },
  });

  const readViews = async (imps: readonly SeenImp[]): Promise<ImpView[]> => {
    if (imps.length === 0) {
      return [];
    }

    const shares = await deps.readShares(imps);

    return imps.map((imp, index) => {
      const nowMs = deps.now();
      const view = showCore(imp, nowMs);
      const diskUsage = deps.readDiskUsage(imp.id);

      // a proxied stream or WebSocket that stays open counts as a request for its whole life
      if (deps.countProxyUses(imp.id) > 0) {
        view.lastRequestAt = new Date(nowMs);
      }

      if (diskUsage !== undefined) {
        view.diskUsage = diskUsage;
      }

      for (const fields of shares.values) {
        Object.assign(view, fields[index]);
      }

      if (shares.missing.length > 0) {
        view.missing = shares.missing;
      }

      return view;
    });
  };

  return { showCore, readViews };
}
