import { formatImpRef, isProjectImpName } from '@impz/api';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

// A name in a project is 3 or more characters with no `--`, so a host label splits one way.
export function checkProjectImpName(name: string, project: string | null): Refused | null {
  return project === null || isProjectImpName(name)
    ? null
    : buildRefused(
        'BAD_REQUEST',
        `imp name ${name} cannot sit in project ${project}: a name in a project is 3 or more characters with no --; ${formatImpRef({ project, name })} is not a valid reference`,
      );
}
