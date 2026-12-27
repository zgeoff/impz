import { formatImpRef } from '@impz/api';
import type { HeldRecord } from '../../core/turns/types';
import { buildRebootNeededError } from '../../platform/errors/build-not-found-error';
import type { ImpVms } from './imp-context';

export function requireNoOopsHold(context: ImpVms, imp: Readonly<HeldRecord>): void {
  if (imp.hasOopsHold && context.kernelOops.readFlag() !== 'clear') {
    throw buildRebootNeededError(formatImpRef(imp));
  }
}
