import type { Caller } from './caller';
import type { Principal } from './types';

// What a way in proves: the principal that decide() takes, and the caller that code not yet moved
// to principals still reads. Both are built from the same credential.
export interface Authenticated {
  readonly caller: Caller;
  readonly principal: Principal;
}
