import type { SlotLease } from '../core/drivers/network/slot-lease';
import { listSlotLeases } from '../core/life/leases/list-slot-leases';
import { readSlotLease } from '../core/life/leases/read-slot-lease';
import { readReleasedSlots } from '../core/life/remove/read-open-removals';
import type { openTableCore } from '../core/tables/open-table-core';
import type { ImpDatabase } from '../platform/db/open-database';
import type { PolicyLease, PolicyLeases } from '../services/network-policy/types';

export type LeaseReads = Pick<Awaited<ReturnType<typeof openTableCore>>, 'readLegacyQueries'>;

// Tells the network policy where the traffic of an imp comes from.
export function createPolicyLeases(db: ImpDatabase, core: LeaseReads): PolicyLeases {
  return {
    readImpLease: async (impID, trx) => {
      const queries = trx === undefined ? db : core.readLegacyQueries(trx);

      const lease = await readSlotLease(queries, { impId: impID });

      return toPolicyLease(lease);
    },
    listLeaseIDs: async () => {
      const leases = await listSlotLeases(db);

      return new Map(leases.map((lease) => [lease.impId, lease.leaseId]));
    },
    readLease: async (leaseID) => {
      const lease = await readSlotLease(db, { leaseId: leaseID });

      return toPolicyLease(lease);
    },
    readReleasedSlots: () => readReleasedSlots(db),
  };
}

function toPolicyLease(lease: SlotLease | null): PolicyLease | null {
  return lease === null
    ? null
    : { leaseID: lease.leaseId, address: lease.outsideIp, address6: lease.outsideIp6 };
}
