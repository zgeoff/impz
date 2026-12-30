import type { ImpChangeReason, ImpEventDetail } from '@impz/api';
import { appendImpEvent } from './append-imp-event';
import type { ImpRecord } from './list-imps';
import type { ImpQueries } from './open-database';

interface ImpChange {
  readonly reason: ImpChangeReason;
  readonly detail?: ImpEventDetail | undefined;
  readonly fromHostLabel?: string | undefined;
  readonly sleepVMID?: string | undefined;
  readonly claimVisibility?: { readonly before: ImpRecord | null };
}

// Run it in the transaction that changed the imp's row.
export async function appendImpChange(
  db: ImpQueries,
  at: number,
  imp: ImpRecord,
  change: ImpChange,
): Promise<ImpRecord> {
  await appendImpEvent(
    db,
    {
      ev: 'ImpChanged',
      imp: change.sleepVMID === undefined ? imp : { ...imp, sleepVMID: change.sleepVMID },
      reason: change.reason,
      ...(change.detail !== undefined && { detail: change.detail }),
      ...(change.fromHostLabel !== undefined && { fromHostLabel: change.fromHostLabel }),
      ...(change.claimVisibility !== undefined && { claimVisibility: change.claimVisibility }),
    },
    at,
  );

  return imp;
}
