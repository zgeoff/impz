import { pick } from '@zgeoff/std';
import { openTableCore } from '../../core/tables/open-table-core';
import { createNewPolicyWriter } from '../../impd/create-new-policy-writer';
import { createPolicyGuests } from '../../impd/create-policy-guests';
import { createPolicyLeases } from '../../impd/create-policy-leases';
import { PART_COLUMNS } from '../../impd/generated-parts/part-columns';
import type { ImpDatabase } from '../../platform/db/open-database';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { makeWriteNewImpPolicy } from '../../services/network-policy/make-write-new-imp-policy';
import { createPolicyStore } from '../../services/network-policy/storage/create-policy-store';
import { openPolicyTables } from '../../services/network-policy/storage/open-policy-tables';

// The part of impd's table core that the network policy runs on, with its tables on it, for a test
// that boots no impd.
export async function createTestPolicyCore(db: ImpDatabase) {
  const core = await openTableCore(db, {
    requireLiveCredential,
    columns: pick(PART_COLUMNS, ['networks', 'network_members', 'egress_policies', 'owed_flushes']),
    existing: [],
    reservedLabels: [],
    activity: { isBusy: () => false, uses: () => ({}) },
  });

  const storage = openPolicyTables(core);
  const guests = createPolicyGuests(db);
  const store = createPolicyStore(storage, guests);
  const writeNewImpPolicy = makeWriteNewImpPolicy(storage, store, db.log.now);

  return {
    transact: core.transact,
    imps: core.imps,
    storage,
    guests,
    leases: createPolicyLeases(db, core),
    store,
    writeNewPolicy: createNewPolicyWriter(core, writeNewImpPolicy),
  };
}
