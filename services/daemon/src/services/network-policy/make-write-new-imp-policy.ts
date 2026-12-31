import { buildNoNetworkRefusal } from './build-no-network-refusal';
import type { PolicyTables } from './storage/open-policy-tables';
import { toStoredPolicy } from './storage/to-stored-policy';
import type { PolicyStore, WriteNewImpPolicy } from './types';

// Writes what a new imp may reach, in the transaction that makes the imp. The firewall gets it when
// the imp starts.
export function makeWriteNewImpPolicy(
  storage: PolicyTables,
  store: Pick<PolicyStore, 'readNetworkByName'>,
  now: () => number,
): WriteNewImpPolicy {
  const tables = storage.tables;

  return async (trx, imp, chosen) => {
    await tables.putFor(trx, imp, 'egress_policies', toStoredPolicy(chosen.policy));

    for (const name of new Set(chosen.networks)) {
      const found = await store.readNetworkByName(name, trx);

      if (found === undefined && !chosen.makesNetworks) {
        return buildNoNetworkRefusal(name);
      }

      const network = found ?? { id: Bun.randomUUIDv7(), name, created_at: now() };

      if (found === undefined) {
        await tables.insert(trx, 'networks', network);
      }

      await tables.putFor(trx, imp, 'network_members', { network_id: network.id });
    }

    return null;
  };
}
