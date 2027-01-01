import { toTagged } from '@zgeoff/std';
import type { ImpRecord } from '../rows/list-imps';
import type { ImpID } from '../tables/types';
import type { CallAsk, RequireCheck } from './ask';
import { formatAskedImp } from './format-asked-imp';

interface CheckContext {
  readonly requireCheck: RequireCheck;
}

export async function requireAskAllowed(
  context: Readonly<CheckContext>,
  ask: Readonly<CallAsk>,
  imp: ImpRecord,
): Promise<void> {
  if (ask.by !== 'impd') {
    await context.requireCheck(toTagged<ImpID>(imp.id), ask.by, formatAskedImp(ask, imp));
  }
}
