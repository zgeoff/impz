import { findAddressRefusal, formatAddressRefusal } from '../platform/db/find-address-refusal';
import type { AddressedImp } from '../platform/db/find-address-refusal';

// Why an imp can't have its addresses beside the imps present, in the words that a caller reads, or
// null when it can
export function findNameRefusal(claim: AddressedImp, present: readonly AddressedImp[]) {
  const refusal = findAddressRefusal(claim, present);

  if (refusal === null) {
    return null;
  }

  const message = formatAddressRefusal(claim, refusal);

  if (refusal.kind !== 'taken') {
    return { kind: 'unusable' as const, message };
  }

  return {
    kind: 'taken' as const,
    message,
    label: refusal.label,
    holder: refusal.holder,
    isOfService: refusal.service !== null || refusal.holderService !== null,
  };
}
