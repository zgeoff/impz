import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireCopySource } from './require-copy-source';

// the target of a turn on the source, which the caller must be able to copy
export function toCopyTarget(target: Readonly<ImpTarget>): ImpTarget {
  return {
    ...target,
    checkHeld: (live, imp) => {
      requireCopySource(target, imp, live);
    },
  };
}
