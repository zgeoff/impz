import { decide } from './decide';
import type { Principal } from './types';

// Whether decide() lets the principal manage the host, which only a grant on every imp does.
export function isHostManager(principal: Readonly<Principal>, now: number): boolean {
  return decide({ principal, scope: 'manage', target: { on: 'host' }, now }).allowed;
}
