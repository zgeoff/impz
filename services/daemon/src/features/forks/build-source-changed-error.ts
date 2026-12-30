import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { buildConflictError } from '../../platform/errors/build-not-found-error';

export function buildSourceChangedError(target: Readonly<ImpTarget>) {
  const source = formatImpTarget(target);

  return buildConflictError(
    'imp',
    source,
    `imp ${source} changed during the fork; the fork was not made`,
  );
}
