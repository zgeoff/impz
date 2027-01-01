import { ImpClaimError } from '../../core/claims/imp-claim-error';
import type { NewGrant } from '../../services/secrets-and-grants/grants/types';
import { requireTestImpID } from './require-test-imp-id';
import { resolveTestGrants } from './resolve-test-grants';
import type { GrantHost } from './types';

// Grants the imp a secret as a caller that may do both; throws what the service refuses.
export async function seedGrant(
  host: GrantHost,
  reference: string,
  secret: string,
  options: Readonly<Pick<NewGrant, 'filter' | 'scope'>> = {},
): Promise<void> {
  const grants = await resolveTestGrants(host);
  const impID = await requireTestImpID(host.db, reference);

  const refused = await grants.addGrant({
    impID,
    secret,
    ...options,
    by: { imp: () => Promise.resolve(null), secret: () => () => Promise.resolve(null) },
  });

  if (refused !== null) {
    throw new ImpClaimError(refused);
  }
}
