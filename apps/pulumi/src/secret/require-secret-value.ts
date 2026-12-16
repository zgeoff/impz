import type { Props } from '../values';

// impd never returns a value, so a Secret that was adopted has none until a write sends the
// program's. A create or an update without one has nothing to send.
export function requireSecretValue(props: Readonly<Props>): void {
  if (props['value'] === undefined) {
    throw new Error('a Secret needs its value: set value in the program');
  }
}
