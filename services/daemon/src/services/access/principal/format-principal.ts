import type { Principal } from '../../../platform/caller/types';

export function formatPrincipal(principal: Readonly<Pick<Principal, 'kind' | 'display'>>): string {
  return `${principal.kind} ${principal.display}`;
}
