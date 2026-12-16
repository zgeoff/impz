import type { EgressPolicy } from '@impz/api';
import type { ImpDatabase } from './open-database';
import { parseStoredPolicy } from './read-egress-policy';

export interface BrokerPeer {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly egress: EgressPolicy;
}

export async function readBrokerPeer(
  db: ImpDatabase,
  impId: string,
): Promise<BrokerPeer | undefined> {
  const row = await db
    .selectFrom('imps')
    .select(['id', 'name', 'project', 'egress_policy', 'egress_allow'])
    .where('id', '=', impId)
    .executeTakeFirst();

  return row === undefined
    ? undefined
    : {
        id: row.id,
        name: row.name,
        project: row.project,
        egress: parseStoredPolicy(row.egress_policy, row.egress_allow),
      };
}
