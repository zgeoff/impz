import { formatImpRef } from '@impz/api';
import { checkReboot } from '../../core/life/boot/check-reboot';
import type { HeldRecord } from '../../core/turns/types';
import { buildRebootNeededError } from '../../platform/errors/build-not-found-error';
import type { ImpHost, ImpVms } from './imp-context';

export async function requireNoOopsHold(
  context: ImpVms & ImpHost,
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
