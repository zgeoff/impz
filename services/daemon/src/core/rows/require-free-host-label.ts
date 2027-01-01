import type { ImpQueries } from '../../platform/db/open-database';
import { buildAddressRefusalError } from './build-address-refusal-error';
import type { AddressedImp } from './find-address-refusal';
import { ImpClashError } from './imp-clash-error';
import { readAddressRefusal } from './read-address-refusal';

// Throws when the claimant's own address or one of its services' is too long or held by an imp
// other than the claimant. A clash between two imps' own addresses is an `ImpClashError`, on the
// name when they share a project and name, and on the label otherwise.
export async function requireFreeHostLabel(
  db: ImpQueries,
  claim: Readonly<AddressedImp>,
): Promise<void> {
  const refusal = await readAddressRefusal(db, claim);

  if (refusal === null) {
    return;
  }

  if (refusal.kind !== 'taken' || refusal.service !== null || refusal.holderService !== null) {
    throw buildAddressRefusalError(claim, refusal);
  }

  const holder = refusal.holder;
  const isSameRef = holder.project === claim.project && holder.name === claim.name;
  const column = isSameRef ? 'name' : 'label';

  throw new ImpClashError(column, holder);
}
