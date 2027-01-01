import { toImpAttributes } from '../core/write-imp/to-imp-attributes';
import { readImpById } from '../platform/db/list-imps';
import type { ImpQueries } from '../platform/db/open-database';
import type { ReadSourceImp } from '../services/access/types';

// Reads the imp that a template was made from, in the transaction of the create that copies it
export function makeSourceReader(queries: ImpQueries): ReadSourceImp {
  return async (id) => {
    const imp = await readImpById(queries, id);

    return imp === undefined ? null : { ...toImpAttributes(imp), claim: imp.claim ?? null };
  };
}
