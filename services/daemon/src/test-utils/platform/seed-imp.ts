import invariant from 'tiny-invariant';
import type { ImpSeed } from '../core/build-mock-new-imp';
import { buildMockNewImp } from '../core/build-mock-new-imp';
import { createImp } from './create-imp';
import type { SeedDeps } from './types';

export async function seedImp(deps: SeedDeps, input: ImpSeed = {}) {
  const imp = await createImp(deps.db, buildMockNewImp(input));

  invariant(imp.state === 'creating');

  return imp;
}
