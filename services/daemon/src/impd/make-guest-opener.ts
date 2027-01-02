import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Caller } from '../api/types';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import type { OpenGuest, UseRequest } from '../core/uses/types';
import type { Ask } from '../core/write-imp/ask';
import type { Imp } from '../core/write-imp/imp';
import { showCallerRefusal } from './show-caller-refusal';

interface OpenerDeps {
  readonly openGuest: OpenImpGuest;
  readonly now: () => number;

  // turns an error that the core throws into the refusal that it stands for
  readonly toRefusal: (error: unknown) => Refused;
}

type OpenGuestFor = (
  caller: Caller | null,
  ask: Ask,
  how: UseRequest,
) => Promise<OpenGuest | Refused>;

export function makeGuestOpener(deps: OpenerDeps): OpenGuestFor {
  const open = async (ask: Ask, how: UseRequest): Promise<OpenGuest | Refused> => {
    const opened = await toSettledResult(
      deps.openGuest(
        { id: ask.id, by: ask.by, reference: ask.id },
        { ...how, ...(ask.signal !== undefined && { signal: ask.signal }) },
      ),
    );

    if (opened.status === 'rejected') {
      return deps.toRefusal(opened.reason);
    }

    const guest = opened.value;

    if (isRefused(guest)) {
      return guest;
    }

    const imp = guest.imp;

    if (!guest.available) {
      return buildAwayRefusal(imp);
    }

    invariant(imp.vmID !== null, 'An open guest has a VM.');

    return {
      id: ask.id,
      vmID: imp.vmID,
      dial: guest.dial,
      wokeMs: guest.wokeMs,
      end: guest.end,
    };
  };

  return async (caller, ask, how) => {
    const opened = await open(ask, how);

    return showCallerRefusal(opened, caller, deps.now());
  };
}

function buildAwayRefusal(imp: Pick<Imp, 'name' | 'state'>): Refused {
  return imp.state === 'running'
    ? buildRefused('BUSY', `imp ${imp.name} is busy; try again`)
    : buildRefused('INVALID_STATE', `imp ${imp.name} is ${imp.state}`, {
        state: imp.state,
        allowed: ['running'],
      });
}
