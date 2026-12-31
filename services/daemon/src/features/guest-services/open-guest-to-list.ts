import { toSettledResult } from '@zgeoff/std';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { OpenGuest } from '../../core/uses/types';
import type { Imp } from '../../core/write-imp/imp';
import { SERVICE_LIST_WAIT_MS } from './constants';
import { readAskedImp } from './read-asked-imp';
import type { GuestDeps, ServiceAsk } from './types';

type ListedGuest =
  | { readonly kind: 'open'; readonly opened: OpenGuest }
  | { readonly kind: 'asleep'; readonly imp: Imp };

// Opens a running imp's guest, and wakes nothing. It waits up to 10 s for a change that has the imp.
export async function openGuestToList(
  deps: Pick<GuestDeps, 'openGuest' | 'transact' | 'readImp' | 'clock'>,
  from: ServiceAsk,
): Promise<ListedGuest | Refused> {
  const found = await readAskedImp(deps, from.ask);

  if (isRefused(found)) {
    return found;
  }

  if (found.state !== 'running') {
    // says why nobody may use an imp that its row shows at rest, such as PARKED
    const tried = await deps.openGuest(from.caller, from.ask, { countAs: null, mode: 'now' });

    if (!isRefused(tried)) {
      return { kind: 'open', opened: tried };
    }

    if (tried.code !== 'BUSY' && tried.code !== 'INVALID_STATE') {
      return tried;
    }

    // its state may have changed before the guest was tried
    const current = await readAskedImp(deps, from.ask);

    if (isRefused(current) || current.state !== 'running') {
      return toListed(current);
    }
  }

  const opened = await openWithin(deps, from);

  if (!isRefused(opened)) {
    return { kind: 'open', opened };
  }

  if (opened.code !== 'INVALID_STATE') {
    return opened;
  }

  // the change that had the imp ended its run
  const after = await readAskedImp(deps, from.ask);

  return isRefused(after) || after.state !== 'running' ? toListed(after) : opened;
}

function toListed(imp: Imp | Refused): ListedGuest | Refused {
  if (isRefused(imp)) {
    return imp;
  }

  return imp.state === 'sleeping'
    ? { kind: 'asleep', imp }
    : buildRefused(
        'INVALID_STATE',
        `cannot list the services of an imp that is ${imp.state} (allowed: running, sleeping)`,
        { state: imp.state, allowed: ['running', 'sleeping'] },
      );
}

async function openWithin(
  deps: Pick<GuestDeps, 'openGuest' | 'clock'>,
  from: ServiceAsk,
): Promise<OpenGuest | Refused> {
  const limit = new AbortController();

  const cancelLimit = deps.clock.schedule(() => {
    limit.abort();
  }, SERVICE_LIST_WAIT_MS);

  const signals = from.ask.signal === undefined ? [] : [from.ask.signal];
  const ask = { ...from.ask, signal: AbortSignal.any([limit.signal, ...signals]) };

  const opened = await toSettledResult(
    deps.openGuest(from.caller, ask, { countAs: null, mode: 'wait' }),
  );

  cancelLimit();

  if (opened.status === 'fulfilled') {
    return opened.value;
  }

  if (!limit.signal.aborted) {
    throw opened.reason;
  }

  return buildRefused(
    'INVALID_STATE',
    'The imp was busy for 10 seconds. List its services again once the change has ended.',
    { state: 'running', allowed: ['running', 'sleeping'] },
  );
}
