import type { ImpAttributes } from '@impz/api';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

interface AddressClash {
  // what the caller asked for that can't have the address
  readonly kind: 'imp' | 'service';
  readonly name: string;

  // names nothing that the caller didn't name
  readonly message: string;
}

interface AddressHolder {
  // the message with the imp that has the address
  readonly fullMessage: string;

  // the imp that has the address, null when no caller may hear of it
  readonly holder: ImpAttributes | null;
}

const holders = new WeakMap<Refused, AddressHolder>();

// Another imp has the address. The refusal leaves that imp out, so a path that forgets to ask who
// may see it tells nobody.
export function buildAddressTakenRefusal(clash: AddressClash, holder: AddressHolder): Refused {
  const refused = buildRefused('CONFLICT', clash.message, { kind: clash.kind, name: clash.name });

  holders.set(refused, holder);

  return refused;
}

// what only a caller who may see the other imp can read of this very refusal
export function readAddressHolder(refused: Refused): AddressHolder | undefined {
  return holders.get(refused);
}
