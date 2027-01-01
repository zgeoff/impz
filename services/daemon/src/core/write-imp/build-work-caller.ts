import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpID } from '../tables/types';
import type { CheckedTarget, RequireCheck, WorkCaller } from './ask';

interface CheckContext {
  readonly requireCheck: RequireCheck;
}

// undefined for impd's own work, which no caller asked for
export function buildWorkCaller(
  context: CheckContext,
  target: Readonly<CheckedTarget>,
  imp: ImpRecord,
): WorkCaller | undefined {
  const caller = target.caller;
  const by = target.by;

  if (caller === undefined && by === undefined) {
    return undefined;
  }

  invariant(caller !== undefined && by !== undefined, 'Stored work names its caller and its check');

  return {
    id: caller.id,
    requireAllowed: (trx) =>
      context.requireCheck(toTagged<ImpID>(imp.id), by, formatImpTarget(target), trx),
  };
}
