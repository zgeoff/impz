import type { ImpVmPaths } from '../../storage/vm-paths';
import { readHandlerState } from './start-uffd-handler';

// with no handler, the snapshot's untouched pages would read as zeros
export function makeMemoryCheck(procRoot: string): (paths: ImpVmPaths) => void {
  return (paths) => {
    if (readHandlerState(paths, procRoot).state === 'gone') {
      throw new Error('its page handler is gone, so its memory cannot be read');
    }
  };
}
