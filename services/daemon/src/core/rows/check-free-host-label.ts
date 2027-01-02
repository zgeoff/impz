import { formatImpRef } from '@impz/api';
import type { ImpQueries } from '../../platform/db/open-database';
import { buildAddressTakenRefusal } from '../errors/build-address-taken-refusal';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { formatAddressRefusal } from './find-address-refusal';
import type { AddressRefusal, AddressedImp } from './find-address-refusal';
import type { ImpRecord } from './list-imps';
import { readAddressRefusal } from './read-address-refusal';

// Refuses when the claimant's own address or one of its services' is too long or held by an imp
// other than the claimant.
export async function checkFreeHostLabel(
  db: ImpQueries,
  claim: Readonly<AddressedImp>,
): Promise<Refused | null> {
  const refusal = await readAddressRefusal(db, claim);

  return refusal === null ? null : buildAddressRefused(claim, refusal);
}

function buildAddressRefused(
  claim: Readonly<AddressedImp>,
  refusal: Readonly<AddressRefusal<ImpRecord>>,
): Refused {
  const fullMessage = formatAddressRefusal(claim, refusal);

  if (refusal.kind !== 'taken') {
    return buildRefused('BAD_REQUEST', fullMessage);
  }

  const holder = refusal.holder;
  const visible = holder.claim?.isHidden === true ? null : holder;

  if (refusal.service !== null || refusal.holderService !== null) {
    return buildAddressTakenRefusal(
      {
        ...(refusal.service === null
          ? { kind: 'imp', name: claim.name }
          : { kind: 'service', name: refusal.service }),
        message: formatAddressRefusal(claim, refusal, false),
      },
      { fullMessage, holder: visible },
    );
  }

  const ref = formatImpRef(claim);
  const holderRef = formatImpRef(holder);

  // the same project and name is plainly a repeat
  if (holderRef === ref) {
    return buildRefused('CONFLICT', `imp ${ref} already exists`, { kind: 'imp', name: ref });
  }

  const clash = `imp ${ref} would share its host label with`;

  return buildAddressTakenRefusal(
    {
      kind: 'imp',
      name: ref,
      message: `${clash} another imp; choose another name or project`,
    },
    { fullMessage: `${clash} imp ${holderRef}`, holder: visible },
  );
}
