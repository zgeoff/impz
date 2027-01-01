import { formatImpRef } from '@impz/api';
import { ImpdError } from '../../../platform/errors/impd-error';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { CheckedTarget, RequireCheck } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import type { ClaimToken } from '../../write-imp/claim';
import type { StoredRemovals, createParkedRemovals } from './create-parked-removals';
import type { RemovalCalls } from './types';

interface RemovalsDeps extends RemovalCalls {
  readonly stored: Pick<ReturnType<typeof createParkedRemovals>, 'connect'>;
  readonly turns: Pick<ImpTurns, 'withImp' | 'withImpId'>;
  readonly requireCheck: RequireCheck;
}

interface DestroyOptions {
  // refuses an imp of this name with another ID
  readonly id?: string | undefined;
}

export interface Removals {
  readonly destroyImp: (name: CheckedTarget, options?: DestroyOptions) => Promise<void>;

  // removes an imp for impd's own work, and does nothing when the imp is gone
  readonly destroyImpId: (id: string, token?: ClaimToken) => Promise<void>;
  readonly resumeRemoval: StoredRemovals['resume'];
}

export function createRemovals(deps: RemovalsDeps): Removals {
  const stored = deps.stored.connect(deps);

  return {
    destroyImp: async (name, options = {}) => {
      await deps.turns.withImp(
        name,
        async (imp) => {
          if (options.id !== undefined && imp.id !== options.id) {
            throw buildIDChangedError(formatImpRef(imp), options.id);
          }

          await stored.remove(imp, buildWorkCaller(deps, name, imp));
        },
        { removal: 'ordinary' },
      );
    },
    destroyImpId: async (id, token) => {
      await deps.turns.withImpId(
        id,
        async (imp) => {
          if (imp !== undefined) {
            await stored.remove(imp);
          }
        },
        { removal: 'internal', ...(token !== undefined && { token }) },
      );
    },
    resumeRemoval: stored.resume,
  };
}

function buildIDChangedError(name: string, id: string): ImpdError {
  return new ImpdError('CONFLICT', {
    message: `imp ${name} is no longer the imp with id ${id}`,
    data: { kind: 'imp', name, reason: 'id_changed' },
  });
}
