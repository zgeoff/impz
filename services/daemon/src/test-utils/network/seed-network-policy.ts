import type { EgressPolicy } from '@impz/api';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { createTestPolicyCore } from './create-test-policy-core';

interface PolicySeed {
  // left out, the imp is open
  readonly policy?: EgressPolicy;

  // each network the imp joins, made when the host lacks it
  readonly networks?: readonly string[];
}

// Gives an imp that a test wrote as a bare row the network policy that a create writes beside it.
export async function seedNetworkPolicy(
  db: LoggedDatabase,
  impID: string,
  seed: Readonly<PolicySeed> = {},
): Promise<void> {
  const core = await createTestPolicyCore(db);

  await withImpTransaction(db, (trx) =>
    core.writeNewPolicy(trx, impID, {
      policy: seed.policy ?? { mode: 'open', allow: [] },
      networks: seed.networks ?? [],
      makesNetworks: true,
    }),
  );
}
