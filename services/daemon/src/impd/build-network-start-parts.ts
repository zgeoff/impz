import type { SlotLease } from '../core/drivers/network/slot-lease';
import type { AgentDial } from '../core/drivers/vm/types';
import type { StartPart, StartedGuest } from '../core/life/hooks/types';
import type { Refused } from '../core/tables/refused';
import { readStoredImp } from '../core/write-imp/read-stored-imp';
import type { StoredImp } from '../core/write-imp/stored-imp';
import type { ImpDatabase } from '../platform/db/open-database';

interface NetworkStartDeps {
  readonly db: ImpDatabase;
  readonly egress: {
    readonly prepareSlot: (impID: string) => Promise<Refused | null>;
    readonly releaseSlot: (slot: number) => Promise<void>;
    readonly flushFlows: (lease: SlotLease) => Promise<void>;
    readonly drainResolver: (lease: SlotLease) => Promise<void>;
  };
  readonly broker: {
    readonly setUpGuest: (
      guest: StartedGuest,
      dial: AgentDial,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly closeGuest: (impID: string) => void;
    readonly endLease: (lease: SlotLease) => Promise<void>;
  };
  readonly dialImp: (imp: StoredImp) => AgentDial;
}

// What each network service does in a start, and at the end of a slot. The core can't import the
// network layer, so its services join the starts here.
export function buildNetworkStartParts(deps: Readonly<NetworkStartDeps>): readonly StartPart[] {
  const egress = deps.egress;
  const broker = deps.broker;

  // after the guest's link is gone, so no new query or connection carries the address
  const freePolicy = async (lease: SlotLease): Promise<void> => {
    await egress.releaseSlot(lease.slot);
    await egress.flushFlows(lease);
    await egress.drainResolver(lease);
  };

  return [
    {
      name: 'network-policy',
      hookCodes: { start: ['POLICY_NOT_IN_FORCE'] },
      hooks: {
        beforeStart: (imp) => egress.prepareSlot(imp.id),
        afterSlotFreed: freePolicy,
      },
    },
    {
      name: 'broker',
      hooks: {
        // A VM that died before its imp's row named it ends with no news of its end, so what its
        // guest left open closes here, before the next guest can connect.
        beforeStart: (imp) => {
          broker.closeGuest(imp.id);

          return Promise.resolve(null);
        },

        afterStart: async (guest, signal) => {
          const imp = await readStoredImp(deps.db, guest.id);

          if (imp?.vmID === guest.vmId) {
            await broker.setUpGuest(guest, deps.dialImp(imp), signal);
          }
        },
        afterSlotFreed: (lease) => broker.endLease(lease),
      },
    },
  ];
}
