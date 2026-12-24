import { buildRefused } from '../../core/build-refused';
import type { Caller, Imp, Refused } from '../../core/types';
import { toLeaseSummary } from './to-lease-summary';
import type { LeaseRow } from './types';

// Refuses a sleep or a stop. Each caller reads its own text, so put what a lease shows there only
// for a lease that the caller may see.
export function buildLeasedRefusal(imp: Pick<Imp, 'name'>, blocking: readonly LeaseRow[]): Refused {
  const showTo = (caller: Caller | null) => ({
    message: `imp ${imp.name} has ${String(blocking.length)} lease(s); force ends them`,
    data: toLeaseSummary(caller, imp.name, blocking),
  });

  const shown = showTo(null);

  return buildRefused('LEASED', shown.message, { data: shown.data, showTo });
}
