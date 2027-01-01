import invariant from 'tiny-invariant';
import type { ImpSeed } from '../core/build-mock-new-imp';
import { seedImpFact } from './seed-imp-fact';
import { seedRunningImp } from './seed-running-imp';
import type { SeedDeps } from './types';

export async function seedSleepingImp(deps: SeedDeps, input: ImpSeed = {}) {
  const running = await seedRunningImp(deps, input);

  const sleeping = await seedImpFact(deps.db, running.id, {
    kind: 'sleeping',
    vmID: running.vmId,
    detail: {},
    sleptAt: new Date(deps.db.log.now()),
  });

  invariant(sleeping.state === 'sleeping');

  return sleeping;
}
