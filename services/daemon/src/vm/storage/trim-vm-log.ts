import { trimLogFile } from '../files/write-regular-file';
import type { ImpPaths } from './build-imp-paths';
import { buildImpVmPaths } from './vm-paths';

export function trimVmLog(paths: ImpPaths): void {
  trimLogFile(buildImpVmPaths(paths).logFile);
}
