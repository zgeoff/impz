import { formatImpRef } from '@impz/api';
import { AddressTakenError } from '../errors/address-taken-error';
import { buildConflictError } from '../errors/build-not-found-error';
import { ImpClashError } from '../rows/imp-clash-error';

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
    holder: holder.claim?.isHidden === true ? null : holder,
  });
}
