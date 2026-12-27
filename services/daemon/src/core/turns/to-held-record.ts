import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { HOLD } from './constants';
import { isHeldRecord } from './is-held-record';
import type { HeldRecord } from './types';

export function toHeldRecord(held: HeldRecord, next: ImpRecord): HeldRecord {
  invariant(isHeldRecord(held) && next.id === held.id, `imp ${next.id} needs its own active turn`);

  return { ...next, [HOLD]: held[HOLD] };
}
