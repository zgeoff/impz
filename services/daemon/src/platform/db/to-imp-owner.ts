import type { PrincipalId } from '@impz/api';

export function toImpOwner(iss: string | null, sub: string | null): PrincipalId | null {
  return iss === null || sub === null ? null : { iss, sub };
}
