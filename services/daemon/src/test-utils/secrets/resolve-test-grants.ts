import type { Grants } from '../../services/secrets-and-grants/grants/types';
import { createTestSecretCore } from './create-test-secret-core';
import type { GrantHost } from './types';

// The grants service of a test's broker, or one on its database when it boots no broker.
export async function resolveTestGrants(host: GrantHost): Promise<Grants> {
  if (host.broker !== undefined) {
    return host.broker.grants;
  }

  const core = await createTestSecretCore(host.db);

  return core.grants;
}
