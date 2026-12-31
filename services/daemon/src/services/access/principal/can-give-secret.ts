import type { SecretRef } from '../../../api/types';
import type { Principal } from '../../../platform/caller/types';
import { hasAllGrant } from './has-all-grant';

// Whether the caller may give an imp the secret under the binding that its generation names.
export function canGiveSecret(
  principal: Readonly<Pick<Principal, 'grants' | 'grantable'>>,
  secret: SecretRef,
): boolean {
  return (
    hasAllGrant(principal, 'manage') ||
    principal.grantable.some(
      (entry) => entry.name === secret.name && entry.generation === secret.generation,
    )
  );
}
