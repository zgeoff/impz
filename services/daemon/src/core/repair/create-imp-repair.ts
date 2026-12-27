import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { TryResult } from '../../platform/process/keyed-mutex';
import type { HeldRecord } from '../turns/types';

interface RepairDependencies {
  readonly db: ImpDatabase;
  readonly tryWithImp: <T>(id: string, work: () => Promise<T>) => Promise<TryResult<T>>;
  readonly tryJoin: <T>(work: () => Promise<T>) => Promise<TryResult<T>>;
  readonly withRecord: <T>(imp: ImpRecord, work: (held: HeldRecord) => Promise<T>) => Promise<T>;
  readonly checkLiveness: (imp: HeldRecord) => Promise<ImpRecord>;
}

export function createImpRepair(deps: RepairDependencies) {
  const readUnderTurn = async (id: string): Promise<ImpRecord | undefined> => {
    const imp = await readImpById(deps.db, id);

    if (imp === undefined) {
      return undefined;
    }

    return deps.withRecord(imp, async (held) => {
      const checked = await deps.checkLiveness(held);

      return checked === held ? imp : checked;
    });
  };

  return {
    readUnderTurn,
    repairImp: async (id: string) => {
      const joined = await deps.tryJoin(() => deps.tryWithImp(id, () => readUnderTurn(id)));

      if (joined.ran && joined.value.ran) {
        return joined.value.value ?? null;
      }

      const recorded = await readImpById(deps.db, id);

      return recorded ?? null;
    },
  };
}
