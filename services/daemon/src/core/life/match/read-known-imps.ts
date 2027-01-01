import { listImps } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { KnownImp } from '../../drivers/vm/types';

// Every imp that has a row, by ID, as the adoption of its VM needs it
export async function readKnownImps(db: ImpDatabase): Promise<ReadonlyMap<string, KnownImp>> {
  const imps = await listImps(db);

  return new Map(imps.map((imp) => [imp.id, { name: imp.name, jailUid: imp.jailUid }]));
}
