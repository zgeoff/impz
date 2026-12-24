import type { ImpRecord } from '../../platform/db/list-imps';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { toCoreImpID } from '../to-core-imp-id';
import type { Imp } from '../types';

export function toCoreImp(record: ImpRecord): Imp {
  return { ...toImpAttributes(record), id: toCoreImpID(record.id), state: record.state };
}
