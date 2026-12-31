import type { openTableCore } from '../core/tables/open-table-core';
import { listSlotLeases } from '../platform/db/list-slot-leases';
import type { ImpDatabase } from '../platform/db/open-database';
import { readSlotLease } from '../platform/db/read-slot-lease';
import type { SlotLease } from '../platform/db/slot-lease';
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
  };
}

function toPolicyLease(lease: SlotLease | null): PolicyLease | null {
  return lease === null
    ? null
    : { leaseID: lease.leaseId, address: lease.outsideIp, address6: lease.outsideIp6 };
}
