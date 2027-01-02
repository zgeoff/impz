import { readStoredImp } from '../core/write-imp/read-stored-imp';
import { toImpAttributes } from '../core/write-imp/to-imp-attributes';
import type { ImpQueries } from '../platform/db/open-database';
import type { ReadSourceImp } from '../services/access/types';

// Reads the imp that a template was made from, in the transaction of the create that copies it
export function makeSourceReader(queries: ImpQueries): ReadSourceImp {
  return async (id) => {
    const imp = await readStoredImp(queries, id);

    return imp === undefined ? null : { ...toImpAttributes(imp), claim: imp.claim };
  };
}
