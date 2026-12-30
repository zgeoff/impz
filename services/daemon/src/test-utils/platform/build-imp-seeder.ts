import type { ImpSeed } from '../imps/build-mock-new-imp';
import { seedImp } from './seed-imp';
import { seedRunningImp } from './seed-running-imp';
import { seedSleepingImp } from './seed-sleeping-imp';
import type { SeedDeps } from './types';

export function buildImpSeeder(deps: SeedDeps) {
  return {
    imp: (input?: ImpSeed) => seedImp(deps, input),
    runningImp: (input?: ImpSeed) => seedRunningImp(deps, input),
    sleepingImp: (input?: ImpSeed) => seedSleepingImp(deps, input),
  };
}
