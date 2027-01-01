import type { ImpAttributes } from '@impz/api';

export function toImpAttributes(imp: Readonly<ImpAttributes>): ImpAttributes {
  return {
    id: imp.id,
    name: imp.name,
    project: imp.project,
    owner: imp.owner,
    labels: imp.labels,
  };
}
