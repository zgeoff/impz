import { toTagged } from '@zgeoff/std';
import type { ImpID } from './types';

export function toCoreImpID(id: string): ImpID {
  return toTagged<ImpID>(id);
}
