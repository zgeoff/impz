import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { CheckedTarget, WorkCaller } from './ask';
import { requireTargetCaller } from './require-target-caller';

// undefined for impd's own work, which no caller asked for
export function buildWorkCaller(
  context: Parameters<typeof requireTargetCaller>[0],
  target: Readonly<CheckedTarget>,
  imp: ImpRecord,
): WorkCaller | undefined {
  if (target.caller === undefined) {
    invariant(target.by === undefined, 'Stored work with a check names its caller');

    return undefined;
  }

  return {
    id: target.caller.id,
    requireAllowed: (trx) => requireTargetCaller(context, target, imp, trx),
  };
}
