import type { SnapshotMeta } from '../core/life/saved-memory/snapshot-meta';
import type { HostFacts, Json } from '../core/tables/types';
import { UNKNOWN_CPU } from '../vm/sleep/cpu-identity';

type SavedWith = Pick<
  SnapshotMeta,
  'cpuFlags' | 'cpuModel' | 'firecrackerVersion' | 'hostKernel' | 'ipv6Prefix' | 'snapshotVersion'
>;

// the settings of a host that a guest's memory names, each with what an operator calls it
const SETTINGS = [
  ['dataDir', 'IMP_DATA_DIR'],
  ['storage', 'the storage backend'],
  ['subnet', 'IMP_SUBNET'],
  ['brokerPort', 'IMP_BROKER_PORT'],
] as const;

// Why another host can't wake the memory of an imp that sleeps here, with every reason. `usesDNS`
// is for a guest that asks this host's DNS servers by address.
export function collectMemoryMismatches(
  memory: Readonly<SavedWith>,
  here: HostFacts,
  there: HostFacts,
  usesDNS: boolean,
): string[] {
  const found: string[] = [];

  const checkFact = (what: string, from: Json | undefined, to: Json | undefined) => {
    if (formatFact(from) !== formatFact(to)) {
      found.push(`${what} differs (${formatFact(from)} here, ${formatFact(to)} there)`);
    }
  };

  if (there['takesMemory'] !== true) {
    found.push('the target takes no memory: set IMP_GUEST_NETNS and IMP_JAILER to true there');
  }

  checkFact('the Firecracker version', memory.firecrackerVersion, there['firecrackerVersion']);
  checkFact('the snapshot format', memory.snapshotVersion, there['snapshotVersion']);
  checkFact('the host kernel', memory.hostKernel, there['hostKernel']);

  if (memory.cpuModel === undefined || memory.cpuFlags === undefined) {
    found.push('the memory does not record its CPU (it is from an older impd)');
  } else if (memory.cpuFlags === UNKNOWN_CPU || there['cpuFlags'] === UNKNOWN_CPU) {
    found.push('a CPU is unknown');
  } else {
    checkFact('the CPU', memory.cpuModel, there['cpuModel']);

    if (memory.cpuFlags !== there['cpuFlags']) {
      found.push('the CPU flags differ');
    }
  }

  // A routed /64 belongs to one host, and `auto` makes a ULA per host.
  if (memory.ipv6Prefix !== undefined && memory.ipv6Prefix !== null) {
    found.push(`the imp has an IPv6 address in ${memory.ipv6Prefix}, this host's prefix`);
  }

  for (const [fact, name] of SETTINGS) {
    checkFact(name, here[fact], there[fact]);
  }

  if (usesDNS) {
    checkFact('IMP_DNS', here['dns'], there['dns']);
  }

  return found;
}

function formatFact(value: Json | undefined): string {
  if (value === undefined) {
    return 'unknown';
  }

  return typeof value === 'string' ? value : JSON.stringify(value);
}
