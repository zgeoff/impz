import type { AgentDial } from '../core/drivers/vm/types';
import type { StartPart } from '../core/life/hooks/types';
import type { Refused } from '../core/tables/refused';
import { readImpById, removeTrustPending } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { SlotLease } from '../platform/db/slot-lease';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';

interface NetworkStartDeps {
  readonly db: ImpDatabase;
  readonly egress: {
    readonly prepareSlot: (impID: string) => Promise<Refused | null>;
    readonly releaseSlot: (slot: number) => Promise<void>;
    readonly flushFlows: (lease: SlotLease) => Promise<void>;
    readonly drainResolver: (lease: SlotLease) => Promise<void>;
  };
  readonly broker: {
    readonly readExecEnv: ReadBrokerExecEnv;
    readonly closeGuest: (impID: string) => void;
    readonly endLease: (lease: SlotLease) => Promise<void>;
  };
  readonly dialImp: (imp: ImpRecord) => AgentDial;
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

        // the first start of an imp that a move brought, whose memory trusts another host
        afterStart: async (guest, signal) => {
          const imp = await readImpById(deps.db, guest.id);

          if (imp?.isTrustPending !== true || imp.vmId !== guest.vmId) {
            return;
          }

          const env = await broker.readExecEnv(imp, deps.dialImp(imp), signal);

          if (env.kind === 'untrusted') {
            throw new Error(env.detail);
          }

          await removeTrustPending(deps.db, imp.id);
        },
        afterSlotFreed: (lease) => broker.endLease(lease),
      },
    },
  ];
}
