import type { Grant } from '@impz/api';
import { requireTestImpID } from './require-test-imp-id';
import { resolveTestGrants } from './resolve-test-grants';
import type { GrantHost } from './types';

export async function listGrants(host: GrantHost, reference: string): Promise<readonly Grant[]> {
  const grants = await resolveTestGrants(host);
  const impID = await requireTestImpID(host.db, reference);

  return grants.listGrants(impID);
}
