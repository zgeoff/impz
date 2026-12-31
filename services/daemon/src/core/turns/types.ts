import type { ImpRecord } from '../../platform/db/list-imps';
import type { HOLD } from './constants';

export type HeldRecord = ImpRecord & { readonly [HOLD]: object };
