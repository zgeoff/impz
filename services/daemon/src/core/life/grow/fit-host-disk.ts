import type { ImpRecord } from '../../../platform/db/list-imps';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { VmDriver } from '../../drivers/vm/types';
import { fitStoppedDisk } from './fit-stopped-disk';
import type { StoppedDiskFit } from './types';

interface HostDiskFit extends StoppedDiskFit {
  readonly vms: Pick<VmDriver, 'probeDiskFree'>;
}

// skipped: a VM may still use the disk
export async function fitHostDisk(
  deps: HostDiskFit,
  imp: Pick<ImpRecord, 'id' | 'name'>,
): Promise<boolean | 'skipped'> {
  try {
    if (!deps.vms.probeDiskFree(imp.id)) {
      return 'skipped';
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('cannot confirm that the disk is free: {error}', { error: String(error) });

    return 'skipped';
  }

  const isGrown = await fitStoppedDisk(deps, imp);

  return isGrown;
}
