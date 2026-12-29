import type { Principal } from '../../../platform/caller/types';
import { decide } from './decide';

export function isHostManager(principal: Readonly<Principal>, nowMs: number): boolean {
  return decide({ principal, scope: 'manage', target: { on: 'host' }, now: nowMs }).allowed;
}
