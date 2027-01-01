import type { LiveGuard } from '../../../api/types';
import type { HostCheck } from '../../../core/write-imp/ask';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { LiveCheck } from '../../../platform/db/types';
import type { openAccessTables } from '../open-access-tables';

export type AccessTables = ReturnType<typeof openAccessTables>;

export type AccessTableSource = AccessTables | ImpDatabase;

interface CheckedTokenWrite {
  readonly by: HostCheck;
}

export type TokenGuard = LiveGuard | CheckedTokenWrite;

export type TokenWriteCheck = LiveCheck | CheckedTokenWrite;
