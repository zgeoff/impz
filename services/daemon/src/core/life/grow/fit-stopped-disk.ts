import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../../platform/db/list-imps';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StoppedDiskFit } from './types';

// Grows the filesystem on a disk that no VM uses. False leaves that to the guest's next boot.
export async function fitStoppedDisk(
  deps: StoppedDiskFit,
  imp: Pick<ImpRecord, 'id' | 'name'>,
): Promise<boolean> {
  const logger = getImpdLogger('imps').with({ imp: imp.name });

  try {
    const isGrown = await deps.growFilesystem(deps.findPaths(imp.id).disk);

    if (!isGrown) {
      logger.info('the filesystem was not unmounted cleanly; its boot grows it');
    }

    return isGrown;
  } catch (error) {
    logger.warning('the host could not grow the filesystem: {error}', {
      error: getErrorMessage(error),
    });

    return false;
  }
}
