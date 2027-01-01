import { toTagged } from '@zgeoff/std';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpID } from '../tables/types';
import type { CheckedTarget, RequireCheck } from './ask';

interface CallerContext {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly requireCheck: RequireCheck;
}

export async function requireTargetCaller(
  context: Readonly<CallerContext>,
  target: Readonly<CheckedTarget>,
  imp: ImpRecord,
  within?: ImpTransaction,
): Promise<void> {
  await (target.by === undefined
    ? target.caller?.requireLive(within ?? context.db, context.now())
    : context.requireCheck(toTagged<ImpID>(imp.id), target.by, formatImpTarget(target), within));
}
