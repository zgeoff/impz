import { formatImpRef, isProjectImpName } from '@impz/api';
import { ImpdError } from '../../platform/errors/impd-error';

// A name in a project is 3 or more characters with no `--`, so a host label splits one way.
export function requireProjectImpName(name: string, project: string | null): void {
  if (project === null || isProjectImpName(name)) {
    return;
  }

  throw new ImpdError('BAD_REQUEST', {
    message: `imp name ${name} cannot sit in project ${project}: a name in a project is 3 or more characters with no --; ${formatImpRef({ project, name })} is not a valid reference`,
  });
}
