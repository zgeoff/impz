import type { AccessGrant } from '@impz/api';
import type { Caller } from './caller';

// A caller from before grants holds one grant: 'all' for no patterns, and a `names` selector
// otherwise.
export function toLegacyGrants(caller: Readonly<Pick<Caller, 'scope' | 'imps'>>): AccessGrant[] {
  return [{ scope: caller.scope, on: caller.imps === null ? 'all' : { names: caller.imps } }];
}
