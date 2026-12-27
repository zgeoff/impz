import type { OutdatedPart, SystemInfo } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { Fallback } from '../../vm/imps-contract/types';
import { readColdBootReason } from '../../vm/runtime';
import type { SnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { collectOutdatedParts, readBootIdentity } from '../../vm/sleep/vm-identity';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';

export interface BootStatus {
  readonly coldBootReason?: string;
  readonly fallback?: Fallback;
  readonly outdated?: readonly OutdatedPart[];
}

export async function readBootStatus(
  imp: Readonly<Pick<ImpRecord, 'state'>>,
  paths: Readonly<ImpPaths>,
  host: Readonly<HostIdentity>,

  // the meta of the memory that the imp sleeps on, which only a sleeping imp reads
  meta: Readonly<SnapshotMeta> | null,
): Promise<BootStatus> {
  if (imp.state === 'sleeping') {
    if (meta === null) {
      return { coldBootReason: 'no snapshot it can load' };
    }

    const reason = readColdBootReason(meta, host);

    return reason === null
      ? withOutdated({}, collectOutdatedParts(meta, host))
      : { coldBootReason: reason };
  }

  if (imp.state !== 'running') {
    return {};
  }

  const vm = await readBootIdentity(paths);

  if (vm === null) {
    return { outdated: ['impd'] };
  }

  const status: BootStatus = {
    ...(vm.bootReason !== null && { coldBootReason: vm.bootReason }),
    ...(vm.fallback !== undefined && vm.fallback !== null && { fallback: vm.fallback }),
  };

  return withOutdated(status, collectOutdatedParts(vm, host));
}

function withOutdated(status: Readonly<BootStatus>, outdated: readonly OutdatedPart[]): BootStatus {
  return outdated.length === 0 ? status : { ...status, outdated };
}

export async function countBootStatuses<T extends Pick<ImpRecord, 'state'>>(
  imps: readonly T[],
  read: (imp: T) => Promise<BootStatus>,
): Promise<SystemInfo['bootStatus']> {
  const outdated = { firecracker: 0, kernel: 0, agent: 0 };
  let noIpv6 = 0;
  let coldBoots = 0;
  const active = imps.filter((imp) => imp.state === 'running' || imp.state === 'sleeping');

  const results = await Promise.all(active.map(async (imp) => ({ imp, status: await read(imp) })));

  for (const result of results) {
    const imp = result.imp;
    const status = result.status;
    const parts = status.outdated ?? [];

    // A running imp's next sleep records what it runs, and the host cannot load
    // a snapshot from an older Firecracker or with no identity.
    const bootsCold =
      imp.state === 'sleeping'
        ? status.coldBootReason !== undefined
        : parts.includes('firecracker') || parts.includes('impd');

    if (bootsCold) {
      coldBoots += 1;
    }

    for (const part of parts) {
      if (part === 'ipv6') {
        noIpv6 += 1;
      } else if (part !== 'impd') {
        outdated[part] += 1;
      }
    }
  }

  return { coldBoots, outdated: noIpv6 === 0 ? outdated : { ...outdated, ipv6: noIpv6 } };
}
