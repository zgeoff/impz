import type { ImpAttributes } from '@impz/api';
import { ImpdError } from './impd-error';

interface AddressClash {
  // what the caller asked for that can't have the address
  readonly kind: 'imp' | 'service';
  readonly name: string;

  // names nothing that the caller didn't name
  readonly message: string;

  // the same, with the imp that has the address
  readonly fullMessage: string;
  readonly holder: ImpAttributes;
}

// Another imp has the address. The message leaves that imp out, so a path that forgets to ask who
// may see it tells nobody.
export class AddressTakenError extends ImpdError<'CONFLICT'> {
  override name = 'AddressTakenError';

  readonly fullMessage: string;

  readonly holder: ImpAttributes;

  constructor(clash: Readonly<AddressClash>) {
    super('CONFLICT', {
      message: clash.message,
      data: { kind: clash.kind, name: clash.name },
    });

    this.fullMessage = clash.fullMessage;
    this.holder = clash.holder;
  }
}
