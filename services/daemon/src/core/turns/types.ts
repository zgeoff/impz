import type { ImpRecord } from '../rows/list-imps';
import type { HOLD } from './constants';

export type HeldRecord = ImpRecord & { readonly [HOLD]: object };
