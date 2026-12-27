import { createLinuxNetworkDriver } from '../drivers/network/create-linux-network-driver';
import type { LinuxNetworkDeps } from '../drivers/network/create-linux-network-driver';
import { createHostTapGuestNetwork } from '../host-net/leases/create-host-tap-guest-network';
import type { HostTapGuestNetworkDeps } from '../host-net/leases/create-host-tap-guest-network';

export function wireGuestNetwork(deps: Omit<HostTapGuestNetworkDeps, 'driver'> & LinuxNetworkDeps) {
  const driver = createLinuxNetworkDriver({
    taps: deps.taps,
    findAddress: deps.findAddress,
    namespace: deps.namespace,
  });

  return createHostTapGuestNetwork({ ...deps, driver });
}
