import type { GatewayPorts } from '../net/build-netns-ruleset';
import type { NetnsDevices } from '../net/netns-devices';
import { createHostTapGuestNetwork } from './create-host-tap-guest-network';
import type { HostTapGuestNetwork, HostTapGuestNetworkDeps } from './create-host-tap-guest-network';
import { createNetnsDriver } from './create-netns-driver';

export interface NetnsGuestNetworkDeps extends Omit<HostTapGuestNetworkDeps, 'makeDriver'> {
  readonly devices: NetnsDevices;

  // names the namespaces
  readonly instance: string;

  // the host ports that a guest reaches at its gateway
  readonly ports: GatewayPorts;
}

// The Linux adapter while namespaces are on: a lease's guest NIC is a tap in a network namespace
// of its own. Leases of imps from before namespaces stay host taps, and this adapter ensures and
// releases those too.
export function createNetnsGuestNetwork(
  deps: Readonly<NetnsGuestNetworkDeps>,
): HostTapGuestNetwork {
  return createHostTapGuestNetwork({
    ...deps,
    makeDriver: (readOwner) =>
      createNetnsDriver({
        db: deps.db,
        devices: deps.devices,
        taps: deps.taps,
        findAddress: deps.findAddress,
        readOwner,
        instance: deps.instance,
        ports: deps.ports,
      }),
  });
}
