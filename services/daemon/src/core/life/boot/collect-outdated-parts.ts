import type { OutdatedPart } from '@impz/api';

interface PartIdentity {
  readonly firecrackerVersion: string;
  readonly guestKernel: string;
  readonly systemDrive: string;
  readonly ipv6Prefix?: string | null | undefined;
}

export function collectOutdatedParts(
  vm: Readonly<PartIdentity>,
  host: Readonly<PartIdentity>,
): OutdatedPart[] {
  const parts: [keyof Omit<PartIdentity, 'ipv6Prefix'>, OutdatedPart][] = [
    ['firecrackerVersion', 'firecracker'],
    ['guestKernel', 'kernel'],
    ['systemDrive', 'agent'],
  ];

  const outdated = parts.filter(([key]) => vm[key] !== host[key]).map(([, part]) => part);
  const hostPrefix = host.ipv6Prefix ?? null;

  return hostPrefix !== null && (vm.ipv6Prefix ?? null) !== hostPrefix
    ? [...outdated, 'ipv6']
    : outdated;
}
