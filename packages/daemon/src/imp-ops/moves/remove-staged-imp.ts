import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

interface StagedImpDeps {
  readonly imps: Pick<Imps, 'destroyStagedImp'>;
}

// Destroys the imp by its ID, so a same-named imp in another project, or with no project, stays.
// The imp goes only if it is still the staged copy of the ticket given when its lock is held, so a
// commit that landed first, or another ticket's copy with the same ID, keeps it.
export async function removeStagedImp(
  deps: StagedImpDeps,
  staged: Readonly<{ id: string; name: string; ticketId: string | null }>,
): Promise<void> {
  await deps.imps.destroyStagedImp(staged.id, staged.ticketId).catch((error: unknown) => {
    getImpdLogger('move')
      .with({ imp: staged.name })
      .warning('a failed receive left the imp: {error}', { error: getErrorMessage(error) });
  });
}
