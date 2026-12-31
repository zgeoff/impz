import { formatImpRef } from '@impz/api';
import { buildRebootNeededError } from '../../../platform/errors/build-not-found-error';
import type { HeldRecord } from '../../turns/types';
import { checkReboot } from '../boot/check-reboot';
import type { StartDependencies } from './types';

export async function requireNoOopsHold(
  context: Pick<StartDependencies, 'db' | 'kernelOops'>,
  imp: Readonly<HeldRecord>,
): Promise<void> {
  if (!imp.hasOopsHold) {
    return;
  }

  const checked = await checkReboot(context.db, imp, context.kernelOops);

  if (checked.hasOopsHold) {
    throw buildRebootNeededError(formatImpRef(imp));
  }
}
