import { parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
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
  readonly listImpRecords: () => Promise<ImpRecord[]>;

  // the imp that an ID, a name or project/name names; undefined for text that is none of those
  readonly readImpRecord: (reference: string) => Promise<ImpRecord | undefined>;

  // the imp a caller's reference names, read once for the call that carries it
  readonly readImpRecordByRef: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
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
    listImpRecords: () => listImps(deps.db),
    readImpRecord: (reference) => {
      const ref = parseImpRef(reference);

      return ref === null ? Promise.resolve(undefined) : readImpByRef(deps.db, ref);
    },
    readImpRecordByRef: (ref) => readImpByRef(deps.db, ref),
  };
}
