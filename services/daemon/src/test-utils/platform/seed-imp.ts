import invariant from 'tiny-invariant';
import { createImp } from '../../platform/db/list-imps';
import type { NewImp } from '../../platform/db/list-imps';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import type { SeedDeps } from './types';

export async function seedImp(deps: SeedDeps, input: Partial<NewImp> = {}) {
  const imp = await createImp(deps.db, buildMockNewImp(input));

  invariant(imp.state === 'creating');

  return imp;
}
