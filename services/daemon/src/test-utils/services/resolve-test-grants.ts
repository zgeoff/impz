import type { Grants } from '../../services/secrets-and-grants/grants/types';
import { createTestSecretCore } from './create-test-secret-core';
import type { GrantHost } from './types';

// The secrets service of a test's impd, or the grants on its database when it boots none.
export async function resolveTestGrants(host: GrantHost): Promise<Grants> {
  if (host.secrets !== undefined) {
    return host.secrets;
  }

  const core = await createTestSecretCore(host.db);

  return core.grants;
}
