import invariant from 'tiny-invariant';
import { updateImpState } from '../../core/state/update-imp-state';
import type { NewImp } from '../../platform/db/list-imps';
import { seedRunningImp } from './seed-running-imp';
import type { SeedDeps } from './types';

export async function seedSleepingImp(deps: SeedDeps, input: Partial<NewImp> = {}) {
  const running = await seedRunningImp(deps, input);

  const sleeping = await updateImpState(deps.db, running.id, {
    reason: 'slept',
    state: 'sleeping',
    vmId: null,
    sleptAt: new Date(deps.db.log.now()),
  });

  invariant(sleeping.state === 'sleeping');

  return sleeping;
}
