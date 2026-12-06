import type { ImpAttributes } from '@impz/api';

// A reference with no imp behind it is checked as an imp that carries the reference's project and
// name, so a caller sees it only when a grant reaches an imp of that project and name; an empty
// name is no imp's name.
export function buildUnknownImp(name: string, project: string | null = null): ImpAttributes {
  return { id: '', name, project, owner: null, labels: {} };
}
