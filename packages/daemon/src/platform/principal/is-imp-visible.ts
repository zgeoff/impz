import type { ImpAttributes, Scope } from '@impz/api';
import { decide } from './decide';
import type { Principal } from './types';

// Whether decide() lets the principal act on the imp at the scope; a list shows an imp at `read`.
export function isImpVisible(
  principal: Readonly<Principal>,
  imp: Readonly<ImpAttributes>,
  scope: Scope,
  now: number,
): boolean {
  return decide({ principal, scope, target: { on: 'imps', imps: [imp], becomes: null }, now })
    .allowed;
}
