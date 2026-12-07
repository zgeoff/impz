import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

interface StagedImpDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<Imps, 'destroyImp'>;
}

// Destroys the imp by its ID, so a same-named imp in another project, or with no project, stays.
export async function removeStagedImp(deps: StagedImpDeps, impId: string): Promise<void> {
  const staged = await readImpById(deps.db, impId);

  if (staged?.moveState !== 'receiving') {
    return;
  }

  await deps.imps
    .destroyImp({ kind: 'resolved', imp: staged }, { isMove: true })
    .catch((error: unknown) => {
      getImpdLogger('move')
        .with({ imp: staged.name })
        .warning('a failed receive left the imp: {error}', { error: getErrorMessage(error) });
    });
}
