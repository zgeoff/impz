import { LabelsSchema } from '@impz/api';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { toImpOwner } from '../../../platform/db/to-imp-owner';
import type { AuditedImpFields } from '../../../services/access/audit/types';

export interface BrokerPeer extends AuditedImpFields {
  readonly id: string;
  readonly name: string;
}

export async function readBrokerPeer(
  db: ImpDatabase,
  impId: string,
): Promise<BrokerPeer | undefined> {
  const row = await db
    .selectFrom('imps')
    .select(['id', 'name', 'project', 'owner_iss', 'owner_sub', 'labels'])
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
      };
}
