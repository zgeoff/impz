import type { ImpDatabase } from '../../../platform/db/open-database';
import type { ImpRecord } from '../../rows/list-imps';
import { buildInvalidStateRefusal } from '../../state/build-invalid-state-refusal';
import { checkTransition } from '../../state/check-transition';
import type { Refused } from '../../tables/refused';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { CallAsk, CheckAsk } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import type { StoredStops } from './create-stored-stops';

interface StopDeps {
  readonly db: ImpDatabase;
  readonly checkAsk: CheckAsk;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly storedStops: Pick<StoredStops, 'stop'>;
}

export interface Stops {
  readonly stopImp: (ask: CallAsk, force?: boolean) => Promise<ImpRecord | Refused>;
}

export function createStops(deps: StopDeps): Stops {
  return {
    stopImp: (ask, force = false) => {
      const how = force ? 'forced' : 'asked';

      return deps.turns.withImp<ImpRecord | Refused>(ask, (imp) => {
        if (imp.state === 'stopped') {
          return Promise.resolve(imp);
        }

        const refused =
          imp.state === 'creating'
            ? buildInvalidStateRefusal(imp.state, ['running', 'sleeping', 'error'], 'stop')
            : checkTransition(imp.state, 'stopped', 'stop');

        return refused === null
          ? deps.storedStops.stop(imp, how, { caller: buildWorkCaller(deps, ask, imp) })
          : Promise.resolve(refused);
      });
    },
  };
}
