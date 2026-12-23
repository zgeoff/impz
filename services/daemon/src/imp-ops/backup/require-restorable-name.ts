import { formatImpRef, isProjectImpName } from '@impz/api';
import { match } from 'ts-pattern';
import { findAddressRefusal, formatAddressRefusal } from '../../platform/db/find-address-refusal';
import type { AddressedImp } from '../../platform/db/find-address-refusal';
import { buildConflictError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';

// A name a backed-up imp can restore under: one that fits its project, and whose addresses, its
// services' included, no present imp holds. A name in a project can clash with an imp that has no
// project.
export function requireRestorableName(
  present: readonly AddressedImp[],
  imp: Readonly<Pick<AddressedImp, 'project' | 'servicePorts'>>,
  name: string,
): void {
  if (imp.project !== null && !isProjectImpName(name)) {
    throw new ImpdError('BAD_REQUEST', {
      message: `${name} cannot name an imp in project ${imp.project}: a name there is 3 or more characters with no doubled hyphen`,
    });
  }

  const claim = { project: imp.project, name, servicePorts: imp.servicePorts };
  const refusal = findAddressRefusal(claim, present);

  if (refusal === null) {
    return;
  }

  const taken = formatImpRef(claim);

  if (refusal.kind !== 'taken') {
    throw new ImpdError('BAD_REQUEST', {
      message: `${formatAddressRefusal(claim, refusal)}; restore it --as another name`,
    });
  }

  const holder = refusal.holder;
  const isBetweenImps = refusal.service === null && refusal.holderService === null;

  const reason = match({ isBetweenImps, isRepeat: formatImpRef(holder) === taken })
    .with({ isBetweenImps: false }, () => formatAddressRefusal(claim, refusal))
    .with({ isRepeat: true }, () => `an imp named ${taken} exists`)
    .with(
      { isRepeat: false },
      () => `${taken} would share its host label ${refusal.label} with imp ${formatImpRef(holder)}`,
    )
    .exhaustive();

  throw buildConflictError('imp', taken, `${reason}; restore it --as another name`);
}
