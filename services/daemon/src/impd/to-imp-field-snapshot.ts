import type { ImpFieldSnapshot } from '../api/types';
import type { StoredImp } from '../core/write-imp/stored-imp';

type ReadImp = Pick<
  StoredImp,
  'awakeMs' | 'id' | 'sleepVMID' | 'sleptAtMs' | 'state' | 'vmID' | 'wakes'
>;

export function toImpFieldSnapshot(imp: ReadImp): ImpFieldSnapshot {
  return {
    id: imp.id,
    state: imp.state,
    vmID: imp.vmID,
    wakeCount: imp.wakes,
    awakeMs: imp.awakeMs,
    sleptAt: imp.sleptAtMs === null ? null : new Date(imp.sleptAtMs),
    sleepVMID: imp.sleepVMID,
  };
}
