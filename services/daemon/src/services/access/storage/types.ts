import type { LiveGuard } from '../../../api/types';
import type { HostCheck } from '../../../core/write-imp/ask';
import type { ImpQueries } from '../../../platform/db/open-database';
import type { openAccessTables } from '../open-access-tables';

export type AccessTables = ReturnType<typeof openAccessTables>;

interface CheckedTokenWrite {
  readonly by: HostCheck;
}

export type TokenGuard = LiveGuard | CheckedTokenWrite;

// runs first in the transaction of the write, with its queries
type LiveCheck = (queries: ImpQueries) => Promise<unknown>;

export type TokenWriteCheck = LiveCheck | CheckedTokenWrite;
