import type { ImpAttributes } from '@impz/api';
import { AddressTakenError } from '../errors/address-taken-error';
import { ImpdError } from '../errors/impd-error';
import { formatAddressRefusal } from './find-address-refusal';
import type { AddressRefusal, AddressedImp } from './find-address-refusal';

export function buildAddressRefusalError(
  claim: Readonly<AddressedImp>,
  refusal: Readonly<AddressRefusal<AddressedImp & ImpAttributes>>,
): ImpdError {
  const fullMessage = formatAddressRefusal(claim, refusal);

  if (refusal.kind !== 'taken') {
    return new ImpdError('BAD_REQUEST', { message: fullMessage });
  }

  return new AddressTakenError({
    ...(refusal.service === null
      ? { kind: 'imp', name: claim.name }
      : { kind: 'service', name: refusal.service }),
    message: formatAddressRefusal(claim, refusal, false),
    fullMessage,
    holder: refusal.holder,
  });
}
