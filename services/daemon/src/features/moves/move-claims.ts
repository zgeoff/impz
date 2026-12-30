import type { HeldRecord } from '../../core/turns/types';
import type { Claim, Claims } from '../../core/write-imp/claim';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export interface MoveClaims extends Pick<Claims, 'buildToken'> {
  readonly buildClaim: (key: string, imp: Readonly<Pick<ImpRecord, 'name' | 'project'>>) => Claim;
  readonly claimSource: (
    connection: ImpTransaction,
    held: HeldRecord,
    key: string,
    target: ImpTarget,
  ) => Promise<void>;
  readonly writeClaim: (
    connection: ImpTransaction,
    imp: ImpRecord,
    key: string,
    replacement: string | null,
  ) => Promise<void>;
}
