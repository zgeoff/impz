import { formatHostLabel, formatImpRef, isProjectImpName } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';

// A name a backed-up imp can restore under: one that fits its project, and whose host label no
// present imp holds, so a name in a project can clash with an imp that has no project.
export function requireRestorableName(
  present: readonly Pick<ImpRecord, 'project' | 'name'>[],
  imp: Readonly<{ project: string | null }>,
  name: string,
): void {
  if (imp.project !== null && !isProjectImpName(name)) {
    throw new ImpdError('BAD_REQUEST', {
      message: `${name} cannot name an imp in project ${imp.project}: a name there is 3 or more characters with no doubled hyphen`,
    });
  }

  const hostLabel = formatHostLabel({ project: imp.project, name });
  const holder = present.find((held) => formatHostLabel(held) === hostLabel);

  if (holder === undefined) {
    return;
  }

  const taken = formatImpRef({ project: imp.project, name });
  const isRepeat = holder.project === imp.project && holder.name === name;

  const message = isRepeat
    ? `an imp named ${taken} exists; restore it --as another name`
    : `${taken} would share its host label ${hostLabel} with imp ${formatImpRef(holder)}; restore it --as another name`;

  throw buildConflictError('imp', taken, message);
}
