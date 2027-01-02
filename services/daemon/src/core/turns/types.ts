import type { ImpRecord } from '../rows/list-imps';
import type { RECORD } from '../write-imp/constants';
import type { StoredImp } from '../write-imp/stored-imp';
import type { HOLD } from './constants';

export type HeldRecord = ImpRecord & { readonly [HOLD]: object };

// An imp whose turn the work has, as the rest of impd gets it from the core and gives it back
export interface HeldImp extends StoredImp {
  readonly [RECORD]: HeldRecord;
}
