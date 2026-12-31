import { LabelsSchema } from '@impz/api';
import type { EgressPolicy } from '@impz/api';
import type { AuditedImpFields } from './list-visible-rows';
import type { ImpDatabase } from './open-database';
import { parseStoredPolicy } from './read-egress-policy';
import { toImpOwner } from './to-imp-owner';

export interface BrokerPeer extends AuditedImpFields {
  readonly id: string;
  readonly name: string;
  readonly egress: EgressPolicy;
}

export async function readBrokerPeer(
  db: ImpDatabase,
  impId: string,
): Promise<BrokerPeer | undefined> {
  const row = await db
    .selectFrom('imps')
    .select([
      'id',
      'name',
      'project',
      'owner_iss',
      'owner_sub',
      'labels',
      'egress_policy',
      'egress_allow',
    ])
    .where('id', '=', impId)
    .executeTakeFirst();

  return row === undefined
    ? undefined
    : {
        id: row.id,
        name: row.name,
        project: row.project,
        owner: toImpOwner(row.owner_iss, row.owner_sub),
        labels: LabelsSchema.parse(JSON.parse(row.labels)),
        egress: parseStoredPolicy(row.egress_policy, row.egress_allow),
      };
}
