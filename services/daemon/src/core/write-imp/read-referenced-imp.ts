import type { ImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import type { ImpQueries } from '../../platform/db/open-database';
import { readImpByRef } from '../rows/read-imp-by-ref';
import type { ImpID } from '../tables/types';
import type { ReferencedImp } from './imp';
import { toImpAttributes } from './to-imp-attributes';

export async function readReferencedImp(
  db: ImpQueries,
  ref: Readonly<ImpRef>,
): Promise<ReferencedImp | null> {
  const row = await readImpByRef(db, ref);

  return row === undefined
    ? null
    : { ...toImpAttributes(row), id: toTagged<ImpID>(row.id), claim: row.claim ?? null };
}
