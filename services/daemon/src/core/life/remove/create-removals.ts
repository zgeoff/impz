import { formatImpRef } from '@impz/api';
import { buildRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { CallAsk, CheckAsk } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import type { ClaimToken } from '../../write-imp/claim';
import type { StoredRemovals, createParkedRemovals } from './create-parked-removals';
import type { RemovalCalls } from './types';

interface RemovalsDeps extends RemovalCalls {
  readonly stored: Pick<ReturnType<typeof createParkedRemovals>, 'connect'>;
  readonly turns: Pick<ImpTurns, 'withImp' | 'withImpId'>;
  readonly checkAsk: CheckAsk;
}

interface DestroyOptions {
  // refuses an imp of this name with another ID
  readonly id?: string | undefined;
}

export interface Removals {
  readonly destroyImp: (ask: CallAsk, options?: DestroyOptions) => Promise<Refused | null>;

  // removes an imp for impd's own work, and does nothing when the imp is gone
  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<Refused | null>;
  readonly resumeRemoval: StoredRemovals['resume'];
}

export function createRemovals(deps: RemovalsDeps): Removals {
  const stored = deps.stored.connect(deps);

  return {
    destroyImp: (ask, options = {}) =>
      deps.turns.withImp(
        ask,
        (imp) =>
          options.id !== undefined && imp.id !== options.id
            ? Promise.resolve(buildIDChangedRefusal(formatImpRef(imp), options.id))
            : stored.remove(imp, buildWorkCaller(deps, ask, imp)),
        { removal: 'ordinary' },
      ),
    destroyImpId: (id, token) =>
      deps.turns.withImpId(
        id,
        (imp) => (imp === undefined ? Promise.resolve(null) : stored.remove(imp)),
        {
          removal: 'internal',
          ...(token !== undefined && { token }),
        },
      ),
    resumeRemoval: stored.resume,
  };
}

function buildIDChangedRefusal(name: string, id: string): Refused {
  return buildRefused('CONFLICT', `imp ${name} is no longer the imp with id ${id}`, {
    kind: 'imp',
    name,
    reason: 'id_changed',
  });
}
