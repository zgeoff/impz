import type { OutdatedPart } from '@impz/api';
import { collectOutdatedParts } from '../../core/life/boot/collect-outdated-parts';
import { readColdBootReason } from '../../core/life/boot/read-cold-boot-reason';
import type { Fallback } from '../../core/life/load/types';
import { readBootIdentity } from '../../core/life/saved-memory/read-boot-identity';
import type { SnapshotMeta } from '../../core/life/saved-memory/snapshot-meta';
import type { ImpRecord } from '../../platform/db/list-imps';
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
