import { match } from 'ts-pattern';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpFact } from './types';

export function decideImpChange(
  imp: Pick<ImpRecord, 'state' | 'vmId'>,
  fact: ImpFact,
): ImpStateChange | null {
  return match(fact)
    .returnType<ImpStateChange | null>()
    .with({ kind: 'sleeping' }, (sleep) => {
      const isFork = sleep.vmID === null;

      if (imp.vmId !== sleep.vmID || imp.state !== (isFork ? 'creating' : 'running')) {
        return null;
      }

      return {
        state: 'sleeping',
        vmId: null,
        reason: 'slept',
        sleptAt: sleep.sleptAt,
        detail: sleep.detail,
        ...(isFork && { via: 'memory fork' as const }),
      };
    })
    .with({ kind: 'running' }, (wake) => {
      if (imp.state !== 'sleeping' || imp.vmId !== null) {
        return null;
      }

      return {
        state: 'running',
        vmId: wake.vmID,
        reason: 'woke',
        error: null,
        sleptAt: null,
        firecrackerVersion: wake.firecrackerVersion,
        detail: wake.detail,
      };
    })
    .exhaustive();
}
