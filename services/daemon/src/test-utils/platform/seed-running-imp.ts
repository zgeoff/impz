import invariant from 'tiny-invariant';
import type { NewImp } from '../../platform/db/list-imps';
import { seedImp } from './seed-imp';
import { seedImpFact } from './seed-imp-fact';
import type { SeedDeps } from './types';

export async function seedRunningImp(deps: SeedDeps, input: Partial<NewImp> = {}) {
  const imp = await seedImp(deps, input);

  const running = await seedImpFact(deps.db, imp.id, {
    kind: 'booted',
    vmID: 'v_active',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  invariant(running.state === 'running');

  return running;
}
