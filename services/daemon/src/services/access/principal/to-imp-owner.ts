import type { PrincipalId } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';

export function toImpOwner(
  principal: Readonly<Pick<Principal, 'id' | 'canOwn'>>,
): PrincipalId | null {
  return principal.canOwn ? principal.id : null;
}
