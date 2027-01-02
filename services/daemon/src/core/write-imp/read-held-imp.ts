import invariant from 'tiny-invariant';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpById } from '../rows/list-imps';
import { toHeldImp } from '../turns/to-held-imp';
import { toHeldRecord } from '../turns/to-held-record';
import type { HeldImp } from '../turns/types';
import { RECORD } from './constants';

// The held imp as its row is now, under the same turn
export async function readHeldImp(db: ImpQueries, held: HeldImp): Promise<HeldImp> {
  const row = await readImpById(db, held.id);

  invariant(row, 'The imp disappeared during its turn.');

  return toHeldImp(toHeldRecord(held[RECORD], row));
}
