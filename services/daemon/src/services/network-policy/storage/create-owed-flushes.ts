import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { ImpID, Trx } from '../../../core/tables/types';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { ImpPair } from '../collect-parted-pairs';
import type { OwedFlush, PolicyLease, PolicyLeases } from '../types';
import type { PolicyTables } from './open-policy-tables';

interface OwedFlushDeps {
  readonly storage: PolicyTables;
  readonly leases: PolicyLeases;
  readonly flushConnections: (address: string) => Promise<void>;
  readonly flushPair: (first: string, second: string) => Promise<void>;
}

export interface OwedFlushes {
  // Each records connections to end, in the transaction of the change that forbids them, and answers
  // what it owes. An imp with no lease has no connection.
  readonly addForImp: (trx: Trx, impID: ImpID) => Promise<readonly OwedFlush[]>;
  readonly addForPairs: (trx: Trx, pairs: readonly ImpPair[]) => Promise<readonly OwedFlush[]>;

  // for a change that is put back; an order that was there before the change stays
  readonly removeOwed: (trx: Trx, owed: readonly OwedFlush[]) => Promise<void>;

  // Ends every connection that is owed, and logs what fails, whose rows stay for the next run.
  // Answers why a connection that this change owes may still be open, or null when none is.
  readonly runOwed: (change: readonly OwedFlush[]) => Promise<string | null>;
}

export function createOwedFlushes(deps: OwedFlushDeps): OwedFlushes {
  const tables = deps.storage.tables;

  const flushLease = async (lease: PolicyLease): Promise<void> => {
    const addresses = lease.address6 === null ? [lease.address] : [lease.address, lease.address6];

    const flushes = await Promise.allSettled(
      addresses.map((address) => deps.flushConnections(address)),
    );

    const failed = flushes.find((flush) => flush.status === 'rejected');

    if (failed !== undefined) {
      throw failed.reason;
    }
  };

  // a lease that has ended took its connections with it
  const flushRow = async (leaseID: string, peerLeaseID: string | null): Promise<void> => {
    const lease = await deps.leases.readLease(leaseID);

    if (lease === null) {
      return;
    }

    if (peerLeaseID === null) {
      await flushLease(lease);

      return;
    }

    const peer = await deps.leases.readLease(peerLeaseID);

    if (peer !== null) {
      await deps.flushPair(lease.address, peer.address);
    }
  };

  return {
    addForImp: async (trx, impID) => {
      const lease = await deps.leases.readImpLease(impID, trx);

      if (lease === null) {
        return [];
      }

      const orders = await tables
        .select(trx)
        .from('owed_flushes')
        .where('leaseID', '=', lease.leaseID)
        .list();

      const owed = orders.find((order) => order.peerLeaseID === null);

      if (owed !== undefined) {
        return [{ id: owed.id, impIDs: [impID], isNew: false }];
      }

      const id = Bun.randomUUIDv7();

      await tables.insert(trx, 'owed_flushes', { id, leaseID: lease.leaseID, peerLeaseID: null });

      return [{ id, impIDs: [impID], isNew: true }];
    },

    addForPairs: async (trx, pairs) => {
      const owed: OwedFlush[] = [];

      for (const [first, second] of pairs) {
        const lease = await deps.leases.readImpLease(first, trx);
        const peer = await deps.leases.readImpLease(second, trx);

        if (lease !== null && peer !== null) {
          const id = Bun.randomUUIDv7();
          const row = { id, leaseID: lease.leaseID, peerLeaseID: peer.leaseID };

          await tables.insert(trx, 'owed_flushes', row);

          owed.push({ id, impIDs: [first, second], isNew: true });
        }
      }

      return owed;
    },

    removeOwed: async (trx, owed) => {
      for (const flush of owed) {
        if (flush.isNew) {
          await tables.remove(trx, 'owed_flushes', { id: flush.id });
        }
      }
    },

    runOwed: async (change) => {
      const failures = new Map<string, string>();

      const read = await toSettledResult(
        tables.select().from('owed_flushes').orderBy('id', 'asc').list(),
      );

      if (read.status === 'rejected') {
        const why = getErrorMessage(read.reason);

        getImpdLogger('egress').warning('reading the connections to end: {error}', { error: why });

        return change.length === 0 ? null : why;
      }

      for (const row of read.value) {
        try {
          await flushRow(row.leaseID, row.peerLeaseID);

          await deps.storage.transact(async (trx) => {
            await tables.remove(trx, 'owed_flushes', { id: row.id });

            return null;
          });
        } catch (error) {
          const why = getErrorMessage(error);

          failures.set(row.id, why);

          getImpdLogger('egress').warning('ending the connections of lease {lease}: {error}', {
            lease: row.leaseID,
            error: why,
          });
        }
      }

      const [failed = null] = change.flatMap((flush) => failures.get(flush.id) ?? []);

      return failed;
    },
  };
}
