import type { CopiedGrants } from '../services/secrets-and-grants/grants/types';

// The secrets of the grants that an imp holds and a later copy of it no longer has
export function collectLostGrants(
  held: Readonly<CopiedGrants>,
  later: Readonly<CopiedGrants>,
): string[] {
  const kept = new Set(collectSecrets(later));

  return collectSecrets(held).filter((secret) => !kept.has(secret));
}

function collectSecrets(copied: Readonly<CopiedGrants>): string[] {
  const listed = [...copied.filteredGrants, ...copied.scopedGrants].map((grant) => grant.secret);

  return [...new Set([...copied.grants, ...listed])];
}
