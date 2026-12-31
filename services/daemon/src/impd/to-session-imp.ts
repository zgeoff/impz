import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../core/tables/types';
import type { Imp } from '../core/write-imp/imp';
import type { ImpRecord } from '../platform/db/list-imps';

export function toSessionImp(
  imp: Pick<ImpRecord, 'id' | 'name' | 'state' | 'vmId'>,
): Pick<Imp, 'id' | 'name' | 'state' | 'vmID'> {
  return { id: toTagged<ImpID>(imp.id), name: imp.name, state: imp.state, vmID: imp.vmId };
}
