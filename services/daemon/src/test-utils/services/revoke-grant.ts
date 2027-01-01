import { ImpClaimError } from '../../core/claims/imp-claim-error';
import { requireTestImpID } from './require-test-imp-id';
import { resolveTestGrants } from './resolve-test-grants';
import type { GrantHost } from './types';

// Takes a secret from the imp as a caller that may; throws what the service refuses.
export async function revokeGrant(
  host: GrantHost,
  reference: string,
  secret: string,
): Promise<void> {
  const grants = await resolveTestGrants(host);
  const impID = await requireTestImpID(host.db, reference);

  const refused = await grants.removeGrant({
    impID,
    secret,
    by: { imp: () => Promise.resolve(null), secret: () => () => Promise.resolve(null) },
  });

  if (refused !== null) {
    throw new ImpClaimError(refused);
  }
}
