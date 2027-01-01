import { readImpByName } from '../../core/rows/list-imps';
import type { CallAsk } from '../../core/write-imp/ask';
import type { ImpQueries } from '../../platform/db/open-database';

// impd's own ask about the imp that has the name now and is in no project, for a test that made the
// imp by name
export async function readAskByName(db: ImpQueries, name: string): Promise<CallAsk> {
  const imp = await readImpByName(db, name);

  if (imp === undefined) {
    throw new Error(`The test has no imp named ${name}`);
  }

  return { id: imp.id, by: 'impd', reference: name };
}
