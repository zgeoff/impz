import invariant from 'tiny-invariant';
import type { ImpRecord } from '../rows/list-imps';
import { buildInvalidStateError } from '../state/build-invalid-state-error';
import { requireTransition } from '../state/require-transition';
import { isRefused } from '../tables/refused';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { CallAsk, RequireCheck } from '../write-imp/ask';
import { buildWorkCaller } from '../write-imp/build-work-caller';
import type { ImpVmOps } from './create-imp-vm-ops';

export interface ImpCommands {
  readonly startImp: (ask: CallAsk) => Promise<ImpRecord>;

  readonly sleepImp: (ask: CallAsk, force?: boolean) => Promise<ImpRecord>;

  readonly wakeImp: (ask: CallAsk, restartError?: boolean) => Promise<ImpRecord>;
}

interface ImpCommandParts {
  readonly requireCheck: RequireCheck;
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
      turns.withImp(ask, async (imp) => {
        if (imp.state === 'sleeping') {
          return imp;
        }

        requireTransition(imp.state, 'sleeping', 'sleep');

        const how = force
          ? { how: 'forced' as const, caller: buildWorkCaller(parts, ask, imp) }
          : 'asked';

        const asleep = await ops.sleepImpVm(imp, how, 'requested');

        invariant(!isRefused(asleep));

        return asleep;
      }),

    wakeImp: (ask, restartError = true) =>
      turns.withImp(ask, async (imp) => {
        if (imp.state === 'error' && !restartError) {
          throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped'], 'wake');
        }

        const running = await ops.requireRunningImp(imp);

        return running;
      }),
  };
}
