import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { buildInvalidStateError } from '../../../platform/errors/build-not-found-error';
import { requireTransition } from '../../state/require-transition';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { CheckedTarget, RequireCheck } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import type { StoredStops } from './create-stored-stops';

interface StopDeps {
  readonly db: ImpDatabase;
  readonly requireCheck: RequireCheck;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly storedStops: Pick<StoredStops, 'stop'>;
}

export interface Stops {
  readonly stopImp: (name: CheckedTarget, force?: boolean) => Promise<ImpRecord>;
}

export function createStops(deps: StopDeps): Stops {
  return {
    stopImp: (name, force = false) => {
      const how = force ? 'forced' : 'asked';

      return deps.turns.withImp(name, async (imp) => {
        if (imp.state === 'stopped') {
          return imp;
        }

        if (imp.state === 'creating') {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'error'], 'stop');
        }

        requireTransition(imp.state, 'stopped', 'stop');

        const stopped = await deps.storedStops.stop(imp, how, {
          caller: buildWorkCaller(deps, name, imp),
        });

        return stopped;
      });
    },
  };
}
