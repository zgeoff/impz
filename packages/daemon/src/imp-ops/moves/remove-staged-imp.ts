import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

interface StagedImpDeps {
  readonly imps: Pick<Imps, 'destroyStagedImp'>;
}

// Destroys the imp by its ID, so a same-named imp in another project, or with no project, stays.
// The imp goes only if it is still a staged copy when its lock is held, so a commit that landed
// first keeps it.
export async function removeStagedImp(
  deps: StagedImpDeps,
  staged: Readonly<{ id: string; name: string }>,
): Promise<void> {
  await deps.imps.destroyStagedImp(staged.id).catch((error: unknown) => {
    getImpdLogger('move')
      .with({ imp: staged.name })
      .warning('a failed receive left the imp: {error}', { error: getErrorMessage(error) });
  });
}
