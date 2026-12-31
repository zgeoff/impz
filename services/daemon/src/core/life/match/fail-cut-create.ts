import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { HeldRecord } from '../../turns/types';
import type { MatchDependencies } from './types';

const CUT_CREATE_ERROR = 'impd stopped while the imp was being created';

// Ends a create that no stored operation goes on with. A VM that won't stop stays on the row.
export async function failCutCreate(
  deps: Pick<MatchDependencies, 'updateState' | 'vms'>,
  imp: HeldRecord,
): Promise<void> {
  const handle = imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId);

  try {
    const isAlive = handle === null ? false : await deps.vms.probeVm(handle);

    if (handle !== null && isAlive) {
      await deps.vms.stopVm(handle, { isGraceful: false });
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('could not stop: {error}', { error: getErrorMessage(error) });

    await deps.updateState(imp, { kind: 'failed', error: CUT_CREATE_ERROR });

    return;
  }

  await deps.updateState(imp, { kind: 'failed', survivor: null, error: CUT_CREATE_ERROR });
}
