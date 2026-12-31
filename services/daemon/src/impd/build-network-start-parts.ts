import type { StartPart } from '../core/life/hooks/types';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { readImpById, removeTrustPending } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { SlotLease } from '../platform/db/slot-lease';
import { ImpdError } from '../platform/errors/impd-error';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import type { AgentDial } from '../vm/imps-contract/agent-dial';

interface NetworkStartDeps {
  readonly db: ImpDatabase;
  readonly egress: {
    readonly prepareSlot: (impID: string) => Promise<void>;
    readonly releaseSlot: (slot: number) => Promise<void>;
    readonly flushFlows: (address: string) => Promise<void>;
    readonly drainResolver: (lease: SlotLease) => Promise<void>;
  };
  readonly broker: {
    readonly readExecEnv: ReadBrokerExecEnv;
    readonly drainSource: (address: string) => Promise<void>;
    readonly forgetLease: (lease: SlotLease) => Promise<void>;
  };
  readonly dialImp: (imp: ImpRecord) => AgentDial;
  readonly proxyHolder: {
    readonly proxy: { readonly closeSlot: (slot: number) => Promise<void> } | null;
  };
}

// What each network service does in a start, and at the end of a slot. The core can't import the
// network layer, so its services join the starts here.
export function buildNetworkStartParts(deps: Readonly<NetworkStartDeps>): readonly StartPart[] {
  const egress = deps.egress;
  const broker = deps.broker;

  // after the guest's link is gone, so no new query or connection carries the address
  const freePolicy = async (lease: SlotLease): Promise<void> => {
    await egress.releaseSlot(lease.slot);
    await egress.flushFlows(lease.outsideIp);

    if (lease.outsideIp6 !== null) {
      await egress.flushFlows(lease.outsideIp6);
    }

    await egress.drainResolver(lease);
  };

  return [
    {
      name: 'network-policy',
      hookCodes: { start: ['PRECONDITION_FAILED'] },
      hooks: {
        beforeStart: (imp) => refusePrecondition(() => egress.prepareSlot(imp.id)),
        afterSlotFreed: freePolicy,
      },
    },
    {
      name: 'broker',
      hooks: {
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
        afterSlotFreed: async (lease) => {
          await broker.drainSource(lease.outsideIp);
          await broker.forgetLease(lease);
        },
      },
    },
    {
      name: 'wake-proxy',
      hooks: {
        afterSlotFreed: async (lease) => {
          await deps.proxyHolder.proxy?.closeSlot(lease.slot);
        },
      },
    },
  ];
}

async function refusePrecondition(run: () => Promise<void>): Promise<Refused | null> {
  try {
    await run();

    return null;
  } catch (error) {
    if (error instanceof ImpdError && error.code === 'PRECONDITION_FAILED') {
      return buildRefused('PRECONDITION_FAILED', error.message);
    }

    throw error;
  }
}
