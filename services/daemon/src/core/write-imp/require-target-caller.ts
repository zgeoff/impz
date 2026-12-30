import { toTagged } from '@zgeoff/std';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveCredential, RequireLiveCredential } from '../../platform/db/types';
import type { ImpID } from '../tables/types';
import type { CheckedTarget, RequireCheck } from './ask';

interface CallerContext {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly requireCheck: RequireCheck;
  readonly requireLiveCredential: RequireLiveCredential;
}

// The caller as it was read, for an action that decides again. A target with a check of its own
// needs no second decision, so it answers undefined, as impd's own work does.
export async function requireTargetCaller(
  context: Readonly<CallerContext>,
  target: Readonly<CheckedTarget>,
  imp: ImpRecord,
): Promise<LiveCredential | undefined> {
  if (target.by !== undefined) {
    await context.requireCheck(toTagged<ImpID>(imp.id), target.by, formatImpTarget(target));

    return undefined;
  }

  if (target.caller === undefined) {
    return undefined;
  }

  const live = await context.requireLiveCredential(context.db, target.caller, context.now());

  target.checkHeld?.(live, imp);

  return live;
}
