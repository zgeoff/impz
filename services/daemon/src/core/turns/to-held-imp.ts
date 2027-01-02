import { RECORD } from '../write-imp/constants';
import { toStoredImp } from '../write-imp/to-stored-imp';
import type { HeldImp, HeldRecord } from './types';

export function toHeldImp(record: HeldRecord): HeldImp {
  return { ...toStoredImp(record), [RECORD]: record };
}
