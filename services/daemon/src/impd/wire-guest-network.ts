import { createSlotLeases } from '../core/life/leases/create-slot-leases';
import type { SlotLeasesDeps } from '../core/life/leases/create-slot-leases';
import { createLinuxNetworkDriver } from '../drivers/network/create-linux-network-driver';
import type { LinuxNetworkDeps } from '../drivers/network/create-linux-network-driver';

export function wireGuestNetwork(deps: Omit<SlotLeasesDeps, 'driver'> & LinuxNetworkDeps) {
  const driver = createLinuxNetworkDriver({
    taps: deps.taps,
    findAddress: deps.findAddress,
    namespace: deps.namespace,
  });

  return createSlotLeases({ ...deps, driver });
}
