import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpHost, ImpVms } from './imp-context';

export async function growStoppedFilesystem(
  context: ImpHost & ImpVms,
  name: string,
  disk: string,
): Promise<boolean> {
  try {
    const isGrown = await context.growFilesystem(disk);

    if (!isGrown) {
      getImpdLogger('imps')
        .with({ imp: name })
        .info('the filesystem was not unmounted cleanly; its boot grows it');
    }

    return isGrown;
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: name })
      .warning('the host could not grow the filesystem: {error}', {
        error: getErrorMessage(error),
      });

    return false;
  }
}
