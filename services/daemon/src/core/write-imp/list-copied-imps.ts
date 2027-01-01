import type { ImpQueries } from '../../platform/db/open-database';
import { listCoreImps } from './read-core-imp';

// The imps of a copy of a database, where nothing runs
export function listCopiedImps(copy: ImpQueries) {
  return listCoreImps(copy, 'all', { isBusy: () => false, uses: () => ({}) });
}
