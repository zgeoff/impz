import { buildConflictError } from '../errors/build-not-found-error';
import { ImpdError } from '../errors/impd-error';
import { formatAddressRefusal } from './find-address-refusal';
import type { AddressRefusal, AddressedImp } from './find-address-refusal';

export function buildAddressRefusalError(
  claim: Readonly<AddressedImp>,
  refusal: Readonly<AddressRefusal>,
): ImpdError {
  const message = formatAddressRefusal(claim, refusal);

  if (refusal.kind !== 'taken') {
    return new ImpdError('BAD_REQUEST', { message });
  }

  return refusal.service === null
    ? buildConflictError('imp', claim.name, message)
    : buildConflictError('service', refusal.service, message);
}
