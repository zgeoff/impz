import type { ImpQueries } from '../../platform/db/open-database';
import type { ImpRecord } from '../rows/list-imps';
import { buildInvalidStateRefusal } from '../state/build-invalid-state-refusal';
import { listColdBoots } from '../state/list-cold-boots';
import type { Refused } from '../tables/refused';

export async function readNotAwakeRefusal(
  db: ImpQueries,
  imp: Readonly<Pick<ImpRecord, 'id' | 'state'>>,
): Promise<Refused> {
  const action = 'attach without a wake to';

  if (imp.state === 'creating') {
    return buildInvalidStateRefusal(imp.state, ['running'], action);
  }

  const coldBoots = await listColdBoots(db, imp.id);

  return buildInvalidStateRefusal(imp.state, ['running'], action, {
    coldBoots: [...coldBoots],
  });
}
