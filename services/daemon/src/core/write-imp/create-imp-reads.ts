import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTurns } from '../turns/create-imp-turns';

interface ImpReadDeps {
  readonly db: ImpDatabase;
  readonly turns: Pick<ImpTurns, 'readImpForView' | 'repairImp' | 'requireAdmission'>;
}

export interface ImpReads {
  // leaves out the imps that a claim hides
  readonly listImps: (include?: (imp: ImpRecord) => boolean) => Promise<ImpRecord[]>;
  readonly repairImp: ImpTurns['repairImp'];

  // repairs the state of the imp first, from its VM
  readonly readImp: ImpTurns['readImpForView'];
}

export function createImpReads(deps: ImpReadDeps): ImpReads {
  return {
    listImps: async (include) => {
      deps.turns.requireAdmission();

      const imps = await listImps(deps.db);

      return imps.filter((imp) => imp.claim?.isHidden !== true && (include?.(imp) ?? true));
    },
    repairImp: deps.turns.repairImp,
    readImp: deps.turns.readImpForView,
  };
}
