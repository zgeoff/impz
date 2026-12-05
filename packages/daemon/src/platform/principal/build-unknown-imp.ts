import type { ImpAttributes } from '@impz/api';

// A name with no imp behind it is checked as an imp with no project, so a caller sees it only
// when a grant reaches an imp of that name; an empty name is no imp's name.
export function buildUnknownImp(name: string): ImpAttributes {
  return { id: '', name, project: null, owner: null, labels: {} };
}
