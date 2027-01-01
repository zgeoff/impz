import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createTurns } from './turns/create-turns';
import type { Turns } from './turns/create-turns';
import { createUseTracker } from './uses/create-use-tracker';
import type { UseTracker } from './uses/create-use-tracker';
import type { Activity } from './write-imp/read-core-imp';

export interface ImpActivity {
  readonly turns: Turns;
  readonly tracker: UseTracker;

  // what a read of an imp shows of both
  readonly activity: Activity;
}

// The turns and the open uses of every imp. The tables read both for each imp that they show, so
// they exist before the tables open.
export function createImpActivity(): ImpActivity {
  const tracker = createUseTracker();

  const turns = createTurns((held, requested) => {
    getImpdLogger('imps').warning(
      'nested wait for imp {requested} while holding {held}: {caller}',
      {
        held,
        requested,
        caller: new Error('nested imp wait').stack,
      },
    );
  });

  return {
    turns,
    tracker,
    activity: {
      isBusy: (id) => turns.countQueued(id) > 0,
      uses: (id) => ({
        exec: tracker.count(id, 'exec'),
        proxy: tracker.count(id, 'proxy'),
        ssh: tracker.count(id, 'ssh'),
        tunnel: tracker.count(id, 'tunnel'),
      }),
    },
  };
}
