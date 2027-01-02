import { toTagged } from '@zgeoff/std';
import type { ImpRecord } from '../rows/list-imps';
import type { Refused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import type { CallAsk, CheckAsk } from './ask';
import { formatAskedImp } from './format-asked-imp';

interface CheckContext {
  readonly checkAsk: CheckAsk;
}

export function checkAskAllowed(
  context: Readonly<CheckContext>,
  ask: Readonly<CallAsk>,
  imp: ImpRecord,
): Promise<Refused | null> {
  return ask.by === 'impd'
    ? Promise.resolve(null)
    : context.checkAsk(toTagged<ImpID>(imp.id), ask.by, formatAskedImp(ask, imp));
}
