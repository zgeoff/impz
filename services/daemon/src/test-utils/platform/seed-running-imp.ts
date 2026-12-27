import invariant from 'tiny-invariant';
import { updateImpState } from '../../core/state/update-imp-state';
import type { NewImp } from '../../platform/db/list-imps';
import { seedImp } from './seed-imp';
import type { SeedDeps } from './types';

export async function seedRunningImp(deps: SeedDeps, input: Partial<NewImp> = {}) {
  const imp = await seedImp(deps, input);

  const running = await updateImpState(deps.db, imp.id, {
    reason: 'booted',
    state: 'running',
    vmId: 'v_active',
  });

  invariant(running.state === 'running');

  return running;
}
