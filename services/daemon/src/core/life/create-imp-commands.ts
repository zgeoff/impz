import type { ImpRecord } from '../rows/list-imps';
import { buildInvalidStateRefusal } from '../state/build-invalid-state-refusal';
import { checkTransition } from '../state/check-transition';
import type { Refused } from '../tables/refused';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { CallAsk, CheckAsk } from '../write-imp/ask';
import { buildWorkCaller } from '../write-imp/build-work-caller';
import type { ImpVmOps } from './create-imp-vm-ops';

export interface ImpCommands {
  readonly startImp: (ask: CallAsk) => Promise<ImpRecord | Refused>;

  readonly sleepImp: (ask: CallAsk, force?: boolean) => Promise<ImpRecord | Refused>;

  readonly wakeImp: (ask: CallAsk, restartError?: boolean) => Promise<ImpRecord | Refused>;
}

interface ImpCommandParts {
  readonly checkAsk: CheckAsk;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly ops: Pick<ImpVmOps, 'requireRunningImp' | 'sleepImpVm'>;
}

// A start, a sleep and a wake that a caller asks for, each under the imp's turn
export function createImpCommands(parts: ImpCommandParts): ImpCommands {
  const turns = parts.turns;
  const ops = parts.ops;

  return {
    startImp: (ask) => turns.withImp(ask, ops.requireRunningImp),

    sleepImp: (ask, force = false) =>
      turns.withImp<ImpRecord | Refused>(ask, (imp) => {
        if (imp.state === 'sleeping') {
          return Promise.resolve(imp);
        }

        const refused = checkTransition(imp.state, 'sleeping', 'sleep');

        if (refused !== null) {
          return Promise.resolve(refused);
        }

        const how = force
          ? { how: 'forced' as const, caller: buildWorkCaller(parts, ask, imp) }
          : 'asked';

        return ops.sleepImpVm(imp, how, 'requested');
      }),

    wakeImp: (ask, restartError = true) =>
      turns.withImp<ImpRecord | Refused>(ask, (imp) => {
        if (imp.state === 'error' && !restartError) {
          return Promise.resolve(
            buildInvalidStateRefusal(imp.state, ['running', 'sleeping', 'stopped'], 'wake'),
          );
        }

        return ops.requireRunningImp(imp);
      }),
  };
}
