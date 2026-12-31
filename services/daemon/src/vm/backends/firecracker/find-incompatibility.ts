import type {
  IncompatiblePart,
  MemoryIdentity,
  UnusableMemory,
} from '../../../core/drivers/vm/types';

// The guest kernel never counts, because the memory holds it. The system drive counts only once
// the drive at its path is gone, because the wake reopens that drive.
export function findIncompatibility(
  memory: Readonly<MemoryIdentity>,
  host: Readonly<MemoryIdentity>,
  isDrivePresent: (path: string) => boolean,
): UnusableMemory | null {
  const same = [
    'vmm',
    'arch',
    'vmmVersion',
    'formatVersion',
    'hostBuild',
    'cpuTemplate',
  ] as const satisfies readonly (keyof MemoryIdentity)[];

  for (const part of same) {
    if (memory[part] !== host[part]) {
      return buildIncompatible(part, memory[part], host[part]);
    }
  }

  if (memory.systemDrivePath === null) {
    return buildIncompatible('systemDrivePath', '', host.systemDrivePath ?? '');
  }

  // a CPU that the metadata never recorded counts as unchanged
  if (memory.cpu.model !== null && memory.cpu.model !== host.cpu.model) {
    return buildIncompatible('cpu', memory.cpu.model, host.cpu.model ?? '');
  }

  // the model is the same, so the flags hashes tell the two CPUs apart
  if (memory.cpu.flags !== null && memory.cpu.flags !== host.cpu.flags) {
    return buildIncompatible(
      'cpu',
      formatCpuFlags(memory.cpu.model, memory.cpu.flags, host.cpu.flags ?? ''),
      formatCpuFlags(host.cpu.model, host.cpu.flags ?? '', memory.cpu.flags),
    );
  }

  // A guest woken with an address in another prefix would keep sending from it.
  if (memory.ipv6Prefix !== null && memory.ipv6Prefix !== host.ipv6Prefix) {
    return buildIncompatible('ipv6Prefix', memory.ipv6Prefix, host.ipv6Prefix ?? 'off');
  }

  // A guest on a host tap holds an address in the subnet it booted in, which the host left.
  if (memory.subnet !== null && host.subnet !== null && memory.subnet !== host.subnet) {
    return buildIncompatible('subnet', memory.subnet, host.subnet);
  }

  if (!isDrivePresent(memory.systemDrivePath)) {
    return buildIncompatible('systemDrive', memory.systemDrive, host.systemDrive);
  }

  return null;
}

function buildIncompatible(
  part: IncompatiblePart,
  was: string,
  now: string,
): Extract<UnusableMemory, { code: 'incompatible' }> {
  return { code: 'incompatible', part, was, now };
}

const FLAGS_HASH_SHOWN = 12;

// Shows the whole hash when the short ones match, so the two texts always differ.
function formatCpuFlags(model: string | null, flags: string, other: string): string {
  const isShortEnough = flags.slice(0, FLAGS_HASH_SHOWN) !== other.slice(0, FLAGS_HASH_SHOWN);

  return `${model ?? ''} flags ${isShortEnough ? flags.slice(0, FLAGS_HASH_SHOWN) : flags}`.trim();
}
