import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

// Starts an imp that a refused send had halted. A start that fails is logged, since the send's own
// failure is the one to report.
export async function startHaltedAgain(
  deps: Readonly<{ imps: Pick<Imps, 'startImp'> }>,
  imp: ImpRecord,
): Promise<void> {
  try {
    await deps.imps.startImp({ kind: 'resolved', imp });
  } catch (error) {
    getImpdLogger('move')
      .with({ imp: imp.name })
      .warning('could not start it again: {error}', { error: getErrorMessage(error) });
  }
}
