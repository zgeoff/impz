import type { ImpRecord } from '../../platform/db/list-imps';
import { HOLD, recordTurns } from './constants';
import type { HeldRecord } from './types';

export function isHeldRecord(imp: ImpRecord & { readonly [HOLD]?: object }): imp is HeldRecord {
  const hold = imp[HOLD];

  return hold !== undefined && recordTurns.get(hold)?.owns(imp.id) === true;
}
