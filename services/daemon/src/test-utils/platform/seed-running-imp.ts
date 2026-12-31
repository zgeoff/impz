import invariant from 'tiny-invariant';
import type { ImpSeed } from '../imps/build-mock-new-imp';
import { seedImp } from './seed-imp';
import { seedImpFact } from './seed-imp-fact';
import type { SeedDeps } from './types';

export async function seedRunningImp(deps: SeedDeps, input: ImpSeed = {}) {
  const imp = await seedImp(deps, input);

  const running = await seedImpFact(deps.db, imp.id, {
    kind: 'running',
    how: 'booted',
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
