import { formatImpRef } from '@impz/api';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import { buildConflictError } from '../../platform/errors/build-not-found-error';

// A label another imp holds says which imp holds it; the same project and name is plainly a repeat.
export function buildImpClashError(error: unknown, project: string | null, name: string) {
  const ref = formatImpRef({ project, name });
  const holder = error instanceof ImpClashError ? error.holder : undefined;

  const message =
    holder === undefined || formatImpRef(holder) === ref
      ? undefined
      : `imp ${ref} would share its host label with imp ${formatImpRef(holder)}`;

  return buildConflictError('imp', ref, message);
}
