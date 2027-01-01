import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../rows/list-imps';
import type { ImpID } from '../tables/types';
import type { CallAsk, RequireCheck, WorkCaller } from './ask';
import { formatAskedImp } from './format-asked-imp';

interface CheckContext {
  readonly requireCheck: RequireCheck;
}

// undefined for impd's own work, which no caller asked for
export function buildWorkCaller(
  context: CheckContext,
  ask: Readonly<CallAsk>,
  imp: ImpRecord,
): WorkCaller | undefined {
  const by = ask.by;
  const callerID = ask.callerID;

  if (by === 'impd') {
    return undefined;
  }

  invariant(callerID !== undefined, 'Stored work names its caller');

  return {
    id: callerID,
    requireAllowed: (trx) =>
      context.requireCheck(toTagged<ImpID>(imp.id), by, formatAskedImp(ask, imp), trx),
  };
}
