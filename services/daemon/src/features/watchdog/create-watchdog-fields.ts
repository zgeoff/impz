import type { ApiPart } from '../../api/types';
import type { FilesID, ImpID } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { WatchedImp } from './types';

type Seen = Pick<Imp, 'id' | 'state' | 'vmID'>;

export interface WatchdogFieldsDeps {
  readonly readKept: () => Promise<ReadonlyMap<string, FilesID>>;
  readonly readSilentSince: (vm: Pick<WatchedImp, 'id' | 'vmId'>) => Date | null;
  readonly readImps: (ids: readonly ImpID[]) => Promise<readonly Seen[]>;
}

export function createWatchdogFields(deps: WatchdogFieldsDeps) {
  const read = async (imps: readonly Seen[]) => {
    const silent = imps.map((imp) => ({
      id: imp.id,
      since: imp.state === 'running' ? deps.readSilentSince({ id: imp.id, vmId: imp.vmID }) : null,
    }));

    const kept = await deps.readKept();

    return new Map(
      silent.map((imp) => {
        const keptMemory = kept.get(imp.id);

        const fields = {
          ...(imp.since !== null && { agentSilentSince: imp.since }),
          ...(keptMemory !== undefined && { keptMemory }),
        };

        return [imp.id, fields];
      }),
    );
  };

  return {
    names: ['agentSilentSince', 'keptMemory'],
    read,
    readEvent: async (ids: readonly ImpID[]) => {
      const imps = await deps.readImps(ids);

      return read(imps);
    },
  } satisfies ApiPart['impFields'];
}
