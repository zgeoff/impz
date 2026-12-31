import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Caller } from '../api/types';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { OpenGuest, UseRequest } from '../core/uses/types';
import type { Ask, CheckedTarget } from '../core/write-imp/ask';
import type { ImpRecord } from '../platform/db/list-imps';
import { toCallerError } from '../services/access/to-caller-error';
import type { AgentDial } from '../vm/imps-contract/agent-dial';

interface OpenerDeps<How extends UseRequest> {
  readonly runtime: {
    readonly openGuest: (
      target: Readonly<CheckedTarget>,
      options: How & { readonly signal?: AbortSignal },
    ) => Promise<{
      readonly imp: ImpRecord;

      // false when a "now" found no guest to open
      readonly available?: boolean;
      readonly end: () => void;
    }>;
    readonly dial: (imp: ImpRecord) => AgentDial;
  };
  readonly now: () => number;

  // turns an error that the runtime throws into the refusal that it stands for
  readonly toRefusal: (error: unknown) => Refused;
}

type OpenGuestFor<How extends UseRequest> = (
  caller: Caller | null,
  ask: Ask,
  how: How,
) => Promise<OpenGuest | Refused>;

// The caller comes first, because a refusal names only the other imps that this caller may see.
// impd's own work has none.
export function makeGuestOpener<How extends UseRequest>(deps: OpenerDeps<How>): OpenGuestFor<How> {
  const runtime = deps.runtime;

  return async (caller, ask, how) => {
    const target: CheckedTarget = {
      kind: 'resolved',
      imp: { id: ask.id, name: ask.id, project: null },
      ...(ask.by !== 'impd' && { by: ask.by }),
    };

    const opened = await toSettledResult(
      runtime.openGuest(target, {
        ...how,
        ...(ask.signal !== undefined && { signal: ask.signal }),
      }),
    );

    if (opened.status === 'rejected') {
      const viewer = caller === null ? null : { principal: caller.principal, nowMs: deps.now() };

      return deps.toRefusal(toCallerError(opened.reason, viewer));
    }

    const guest = opened.value;
    const imp = guest.imp;

    if (guest.available === false) {
      return buildAwayRefusal(imp);
    }

    invariant(imp.vmId !== null, 'An open guest has a VM.');

    return { id: ask.id, vmID: imp.vmId, dial: runtime.dial(imp), end: guest.end };
  };
}

function buildAwayRefusal(imp: Pick<ImpRecord, 'name' | 'state'>): Refused {
  return imp.state === 'running'
    ? buildRefused('BUSY', `imp ${imp.name} is busy; try again`)
    : buildRefused('INVALID_STATE', `imp ${imp.name} is ${imp.state}`, {
        state: imp.state,
        allowed: ['running'],
      });
}
