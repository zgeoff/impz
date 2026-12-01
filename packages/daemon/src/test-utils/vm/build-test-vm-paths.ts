import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { buildImpVmPaths } from '../../vm/storage/vm-paths';
import type { ImpVmPaths } from '../../vm/storage/vm-paths';

// The disk, snapshot and VM paths of an imp, for a test that plays the guest or reads a VM's files.
export function buildTestVmPaths(dataDir: string, impId: string): ImpVmPaths {
  return buildImpVmPaths(buildImpPaths(dataDir, impId));
}
