import { formatImpRef, isProjectImpName } from '@impz/api';
import { match } from 'ts-pattern';
import { BackupError } from './backup-error';
import type { FindNameRefusal, NameRefusal, NamedImp } from './types';

// A name a backed-up imp can restore under: one that fits its project, and whose addresses, its
// services' included, no present imp holds. A name in a project can clash with an imp that has no
// project.
export function requireRestorableName(
  findNameRefusal: FindNameRefusal,
  present: readonly NamedImp[],
  claim: NamedImp,
): void {
  if (claim.project !== null && !isProjectImpName(claim.name)) {
    throw new BackupError(
      'BAD_REQUEST',
      `${claim.name} cannot name an imp in project ${claim.project}: a name there is 3 or more characters with no doubled hyphen`,
    );
  }

  const refusal = findNameRefusal(claim, present);

  if (refusal === null) {
    return;
  }

  if (refusal.kind !== 'taken') {
    throw new BackupError('BAD_REQUEST', `${refusal.message}; restore it --as another name`);
  }

  throw new BackupError('CONFLICT', formatClash(claim, refusal));
}

// Why the imp cannot keep its name beside the present imps, or null when none of them holds its
// addresses.
export function findNameClash(
  findNameRefusal: FindNameRefusal,
  present: readonly NamedImp[],
  imp: NamedImp,
): string | null {
  const claim = { project: imp.project, name: imp.name, servicePorts: imp.servicePorts };
  const refusal = findNameRefusal(claim, present);

  return refusal?.kind === 'taken' ? formatClash(claim, refusal) : null;
}

function formatClash(claim: NamedImp, refusal: Extract<NameRefusal, { kind: 'taken' }>): string {
  const taken = formatImpRef(claim);
  const holder = formatImpRef(refusal.holder);

  const reason = match({ isOfService: refusal.isOfService, isRepeat: holder === taken })
    .with({ isOfService: true }, () => refusal.message)
    .with({ isRepeat: true }, () => `an imp named ${taken} exists`)
    .with(
      { isRepeat: false },
      () => `${taken} would share its host label ${refusal.label} with imp ${holder}`,
    )
    .exhaustive();

  return `${reason}; restore it --as another name`;
}
