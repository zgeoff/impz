import { formatImpRef } from '@impz/api';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import { isImpHidden } from '../../platform/db/is-imp-hidden';
import { AddressTakenError } from '../../platform/errors/address-taken-error';
import { buildConflictError } from '../../platform/errors/build-not-found-error';

export function buildImpClashError(error: unknown, project: string | null, name: string) {
  const ref = formatImpRef({ project, name });
  const holder = error instanceof ImpClashError ? error.holder : undefined;

  // the same project and name is plainly a repeat
  if (holder === undefined || formatImpRef(holder) === ref) {
    return buildConflictError('imp', ref);
  }

  const clash = `imp ${ref} would share its host label with`;

  return new AddressTakenError({
    kind: 'imp',
    name: ref,
    message: `${clash} another imp; choose another name or project`,
    fullMessage: `${clash} imp ${formatImpRef(holder)}`,
    holder: isImpHidden(holder) ? null : holder,
  });
}
