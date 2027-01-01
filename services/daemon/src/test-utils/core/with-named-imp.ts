import type { CallAsk } from '../../core/write-imp/ask';
import type { ImpQueries } from '../../platform/db/open-database';
import { readAskByName } from './read-ask-by-name';

// Runs a command of impd's own on the imp that has the name when this is called
export async function withNamedImp<T>(
  db: ImpQueries,
  name: string,
  command: (ask: CallAsk) => Promise<T>,
): Promise<T> {
  const ask = await readAskByName(db, name);

  return command(ask);
}
