import { toTagged } from '@zgeoff/std';
import type { Holder } from '../../core/files/types';
import { IMP_HOLDER_PREFIX } from './constants';

// Names the hold that makes saved files a checkpoint of the imp.
export function buildImpHolder(impID: string): Holder {
  return toTagged<Holder>(`${IMP_HOLDER_PREFIX}${impID}`);
}
