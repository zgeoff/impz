import { getErrorMessage } from '@impz/shared';
import type { ClaimToken } from '../../core/write-imp/claim';
import { isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { MoveClaims } from './move-claims';

interface StagedImpDeps {
  readonly claims: Pick<MoveClaims, 'buildToken'>;
  readonly imps: {
    readonly destroyImpId: (id: string, kind: undefined, token: ClaimToken) => Promise<void>;
  };
}

// Destroys the imp by its ID, only while it is still the staged copy of the ticket given, so a
// commit that landed first or another ticket's copy keeps it. A failure is logged and thrown, so
// an undo that calls this runs again.
export async function removeStagedImp(
  deps: StagedImpDeps,
  staged: Readonly<{ id: string; name: string }>,
  ticketId: string | null,
): Promise<void> {
  try {
    const key = ticketId === null ? `orphan-arrival/${staged.id}` : `arriving/${ticketId}`;

    await deps.imps.destroyImpId(staged.id, undefined, deps.claims.buildToken(key));
  } catch (error) {
    if (isImpdError(error, 'CLAIM_ENDED') || isImpdError(error, 'CLAIM_CHANGED')) {
      return;
    }

    getImpdLogger('move')
      .with({ imp: staged.name })
      .warning('a failed receive left the imp: {error}', { error: getErrorMessage(error) });

    throw error;
  }
}
