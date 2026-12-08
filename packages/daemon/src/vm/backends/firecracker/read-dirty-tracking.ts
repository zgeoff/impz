import type { FirecrackerClient } from './firecracker-client';

// whether a snapshot of the VM resets a dirty page log that its next diff needs; a VM on 2 MiB pages
// tracks none
export async function readDirtyTracking(
  api: Pick<FirecrackerClient, 'loadMachineConfig'>,
): Promise<boolean> {
  const config = await api.loadMachineConfig();

  return config.isTrackingDirtyPages && config.hugePages !== '2M';
}
