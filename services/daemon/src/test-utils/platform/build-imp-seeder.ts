import type { NewImp } from '../../platform/db/list-imps';
import { seedImp } from './seed-imp';
import { seedRunningImp } from './seed-running-imp';
import { seedSleepingImp } from './seed-sleeping-imp';
import type { SeedDeps } from './types';

export function buildImpSeeder(deps: SeedDeps) {
  return {
    imp: (input?: Partial<NewImp>) => seedImp(deps, input),
    runningImp: (input?: Partial<NewImp>) => seedRunningImp(deps, input),
    sleepingImp: (input?: Partial<NewImp>) => seedSleepingImp(deps, input),
  };
}
