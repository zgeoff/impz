import type { ImpDatabase } from '../../platform/db/open-database';
import { listImps } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import type { Refused } from '../tables/refused';
import type { ImpTurns } from '../turns/create-imp-turns';

interface ImpReadDeps {
  readonly db: ImpDatabase;
  readonly turns: Pick<ImpTurns, 'checkAdmission' | 'readImpForView' | 'repairImp'>;
}

export interface ImpReads {
  // leaves out the imps that a claim hides
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<ImpRecord[] | Refused>;
  readonly repairImp: ImpTurns['repairImp'];

  // repairs the state of the imp first, from its VM
  readonly readImp: ImpTurns['readImpForView'];
}

export function createImpReads(deps: ImpReadDeps): ImpReads {
  return {
    listImps: async (include) => {
      const closed = deps.turns.checkAdmission();

      if (closed !== null) {
        return closed;
      }

      const imps = await listImps(deps.db);

      return imps.filter((imp) => imp.claim?.isHidden !== true && (include?.(imp) ?? true));
    },
    repairImp: deps.turns.repairImp,
    readImp: deps.turns.readImpForView,
  };
}
