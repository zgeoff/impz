import type { HostDriver, KernelFault } from '../../core/drivers/host/types';
import type { KernelOopsWatch } from '../../vm/host/create-kernel-oops-watch';

class BootIDUnavailableError extends Error {
  override readonly name = 'BootIDUnavailableError';
}

export function createHostFaultReader(watch: KernelOopsWatch) {
  let fault: KernelFault | null = null;

  const driver = {
    readFlag: watch.readFlag,
    readKernelFault: () => fault,
    readBootID: () => {
      const id = watch.readCurrentBootId();

      if (id === null) {
        throw new BootIDUnavailableError('The host boot ID is unavailable');
      }

      return id;
    },
  } satisfies Pick<HostDriver, 'readBootID' | 'readKernelFault' | 'readFlag'>;

  const refresh = (listOwners: (threadID: number) => readonly string[]) => {
    const owners = watch.readOopsOwners(listOwners);

    if (owners === null) {
      fault ??= { vmIDs: 'unknown' };
    } else {
      fault = { vmIDs: [...owners] };
    }
  };

  const kernelOops: KernelOopsWatch = {
    ...watch,
    readCurrentBootId: () => {
      try {
        return driver.readBootID();
      } catch (error) {
        if (error instanceof BootIDUnavailableError) {
          return null;
        }

        throw error;
      }
    },
    sampleOopsOwners: refresh,
    readOopsOwners: () => {
      const snapshot = driver.readKernelFault();

      return snapshot === null || snapshot.vmIDs === 'unknown' ? null : new Set(snapshot.vmIDs);
    },
  };

  return { driver, kernelOops };
}
