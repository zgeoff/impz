import { parseImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpID } from '../../core/tables/types';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';

export async function requireTestImpID(db: ImpDatabase, reference: string): Promise<ImpID> {
  const ref = parseImpRef(reference);
  const imp = ref === null ? undefined : await readImpByRef(db, ref);

  invariant(imp, `Expected an imp named ${reference}.`);

  return toTagged<ImpID>(imp.id);
}
