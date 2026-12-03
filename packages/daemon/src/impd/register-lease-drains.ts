import type { HostTapGuestNetwork } from '../host-net/leases/create-host-tap-guest-network';
import type { BrokerService } from '../network/broker/broker-service';
import type { EgressService } from '../network/egress/egress-service';
import type { WakeProxy } from '../network/proxy/wake-proxy';

interface LeaseDrainParts {
  readonly network: Pick<HostTapGuestNetwork, 'registerDrain'>;
  readonly egress: Pick<EgressService, 'releaseSlot' | 'flushFlows' | 'drainResolver'>;
  readonly broker: Pick<BrokerService, 'forgetImp' | 'drainSource'>;
  readonly proxyHolder: { readonly proxy: Pick<WakeProxy, 'closeSlot'> | null };

  // with namespaces on, the resolver and the broker listener drain a guest's address too
  readonly isNetnsOn: boolean;
}

// Each service that keeps state for a guest drains it before the slot is reused. The imps layer
// cannot import the network layer, so the drains register here.
export function registerLeaseDrains(parts: Readonly<LeaseDrainParts>): void {
  parts.network.registerDrain({
    name: 'egress',
    drain: (lease) => parts.egress.releaseSlot(lease.slot),
  });

  parts.network.registerDrain({
    name: 'conntrack',
    drain: async (lease) => {
      await parts.egress.flushFlows(lease.outsideIp);

      if (lease.outsideIp6 !== null) {
        await parts.egress.flushFlows(lease.outsideIp6);
      }
    },
  });

  // after the namespace is gone, so no new query or connection carries the address
  if (parts.isNetnsOn) {
    parts.network.registerDrain({
      name: 'resolver',
      drain: (lease) => parts.egress.drainResolver(lease.outsideIp),
    });

    parts.network.registerDrain({
      name: 'broker-listener',
      drain: (lease) => parts.broker.drainSource(lease.outsideIp),
    });
  }

  parts.network.registerDrain({
    name: 'broker',
    drain: (lease) => parts.broker.forgetImp(lease.impId),
  });

  parts.network.registerDrain({
    name: 'wake-proxy',
    drain: async (lease) => {
      await parts.proxyHolder.proxy?.closeSlot(lease.slot);
    },
  });
}
