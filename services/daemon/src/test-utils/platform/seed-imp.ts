import invariant from 'tiny-invariant';
import { createImp } from '../../platform/db/list-imps';
import type { ImpSeed } from '../imps/build-mock-new-imp';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import type { SeedDeps } from './types';

export async function seedImp(deps: SeedDeps, input: ImpSeed = {}) {
  const imp = await createImp(deps.db, buildMockNewImp(input));

  invariant(imp.state === 'creating');

  return imp;
}
