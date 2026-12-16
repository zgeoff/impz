import type { ImpAttributes } from '@impz/api';
import type { ImpRecord } from './list-imps';

export function toImpAttributes(
  record: Readonly<Pick<ImpRecord, 'id' | 'name' | 'project' | 'owner' | 'labels'>>,
): ImpAttributes {
  return {
    id: record.id,
    name: record.name,
    project: record.project,
    owner: record.owner,
    labels: record.labels,
  };
}
