import type { Config } from '../config';
import { formatSubnet } from '../core/drivers/network/derive-slot-address';
import type { HostFacts } from '../core/tables/types';
import type { HostIdentity } from '../vm/sleep/vm-identity';

type FactsConfig = Pick<
  Config,
  | 'brokerPort'
  | 'dataDir'
  | 'dns'
  | 'guestArch'
  | 'guestNetns'
  | 'jailerBin'
  | 'storageBackend'
  | 'subnet'
>;

// What the source compares before it sends an imp here. A guest's memory names files and addresses
// of the host that wrote it, so an imp that moves asleep needs each of these to be the same.
export function readMoveFacts(config: FactsConfig, identity: Readonly<HostIdentity>): HostFacts {
  return {
    arch: config.guestArch,

    // a guest wakes at another host's address only in a network namespace and a jail of its own
    takesMemory: config.guestNetns !== null && config.jailerBin !== null,
    firecrackerVersion: identity.firecrackerVersion,
    snapshotVersion: identity.snapshotVersion,
    hostKernel: identity.hostKernel,
    cpuModel: identity.cpuModel,
    cpuFlags: identity.cpuFlags,
    dataDir: config.dataDir,
    storage: config.storageBackend,
    subnet: formatSubnet(config.subnet),
    brokerPort: config.brokerPort,
    dns: [...config.dns],
  };
}
