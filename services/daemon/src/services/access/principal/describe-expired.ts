import type { Principal } from '../../../platform/caller/types';

export function describeExpired(principal: Readonly<Pick<Principal, 'kind' | 'display'>>): string {
  return `${principal.kind} ${principal.display} has expired`;
}
