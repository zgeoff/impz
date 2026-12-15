import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

interface StagedImpDeps {
  readonly imps: Pick<Imps, 'destroyStagedImp'>;
}

// Destroys the imp by its ID, only while it is still the staged copy of the ticket given, so a
// commit that landed first or another ticket's copy keeps it. A failure is logged and thrown, so
// an undo that calls this runs again.
export async function removeStagedImp(
  deps: StagedImpDeps,
  staged: Readonly<{ id: string; name: string; ticketId: string | null }>,
): Promise<void> {
  try {
    await deps.imps.destroyStagedImp(staged.id, staged.ticketId);
  } catch (error) {
    getImpdLogger('move')
      .with({ imp: staged.name })
      .warning('a failed receive left the imp: {error}', { error: getErrorMessage(error) });

    throw error;
  }
}
