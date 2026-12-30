import { formatImpRef } from '@impz/api';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import { AddressTakenError } from '../../platform/errors/address-taken-error';
import { buildConflictError } from '../../platform/errors/build-not-found-error';

// A label another imp holds says which imp holds it, to a caller who may see that imp. The same
// project and name is plainly a repeat.
export function buildImpClashError(error: unknown, project: string | null, name: string) {
  const ref = formatImpRef({ project, name });
  const holder = error instanceof ImpClashError ? error.holder : undefined;

  if (holder === undefined || formatImpRef(holder) === ref) {
    return buildConflictError('imp', ref);
  }

  const clash = `imp ${ref} would share its host label with`;

  return new AddressTakenError({
    kind: 'imp',
    name: ref,
    message: `${clash} another imp; choose another name or project`,
    fullMessage: `${clash} imp ${formatImpRef(holder)}`,
    holder,
  });
}
