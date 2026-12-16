import { decide } from './decide';
import type { Principal } from './types';

export function isHostManager(principal: Readonly<Principal>, nowMs: number): boolean {
  return decide({ principal, scope: 'manage', target: { on: 'host' }, now: nowMs }).allowed;
}
