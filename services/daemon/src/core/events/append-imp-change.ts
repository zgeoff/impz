import type { ImpChangeReason, ImpEventDetail } from '@impz/api';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpRecord } from '../rows/list-imps';
import { appendImpEvent } from './append-imp-event';

interface ImpChange {
  readonly reason: ImpChangeReason;
  readonly detail?: ImpEventDetail | undefined;
  readonly fromHostLabel?: string | undefined;
  readonly sleepVMID?: string | undefined;

  // pass it for a change to a field that decides who may see the imp
  readonly was?: ImpRecord;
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
      ...(change.was !== undefined && { was: change.was }),
    },
    at,
  );

  return imp;
}
