import type { ImpVmPaths } from '../../storage/vm-paths';
import type { LoadOptions } from './firecracker-client';
import { VM_DEVICES } from './setup-vm';
import type { LoadPlan } from './types';

// How Firecracker loads a snapshot: the page backend that the memory's page size needs, the tap and
// the vsock socket that stand in for the snapshot's own.
export function buildLoadOptions(
  plan: Readonly<LoadPlan>,
  paths: Pick<ImpVmPaths, 'uffdSocket'>,
): LoadOptions {
  const vsock = plan.vsockPath === undefined ? {} : { vsockPath: plan.vsockPath };

  // a guest that a namespace holds has its NIC on the namespace's tap, whatever tap the snapshot
  // named
  const overrides =
    plan.tap === undefined
      ? {}
      : { overrides: { ifaceId: VM_DEVICES.iface, hostDevName: plan.tap } };

  // the load binds the vsock socket, so the jail's seal waits for the load and lands before the
  // guest runs; KVM's dirty log maps a 2 MiB guest in 4 KiB pages, which takes away what its huge
  // pages gain
  if (plan.hugePages === '2M') {
    return {
      resumeVm: false,
      uffdSocket: paths.uffdSocket,
      hugePages: '2M',
      ...overrides,
      ...vsock,
    };
  }

  return {
    resumeVm: false,
    ...(plan.hasDirtyTracking !== false && { isTrackingDirtyPages: true }),
    ...(plan.hugePages === 'None' && { hugePages: 'None' }),
    ...overrides,
    ...vsock,
  };
}
