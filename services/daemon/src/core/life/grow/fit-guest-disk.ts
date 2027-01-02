import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ImpdError } from '../../../platform/errors/impd-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { isAgentError } from '../../../vm/agent-client/is-agent-error';
import { findImpHandle } from '../../drivers/vm/find-imp-handle';
import type { VmDriver } from '../../drivers/vm/types';
import { RefusalError } from '../../errors/refusal-error';
import type { ImpRecord } from '../../rows/list-imps';
import { buildRefused } from '../../tables/refused';

// Grows the filesystem of a running guest to the size of its disk
export async function fitGuestDisk(
  vms: Pick<VmDriver, 'growDisk'>,
  imp: Pick<ImpRecord, 'project' | 'name' | 'vmId' | 'diskBytes'>,
): Promise<void> {
  try {
    const handle = findImpHandle(imp);

    if (handle === null) {
      throw new Error(`${formatImpRef(imp)} has no VM to grow into its disk`);
    }

    await vms.growDisk(handle, imp.diskBytes);
  } catch (error) {
    const message = getErrorMessage(error);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('the guest did not grow into its disk: {message}', { message });

    if (isAgentError(error, 'AGENT_OUTDATED')) {
      throw new RefusalError(
        buildRefused(
          'AGENT_OUTDATED',
          "the disk grew, but the imp's agent is too old to grow its filesystem while it runs; its next boot does (stop and start the imp)",
        ),
      );
    }

    throw new ImpdError('INTERNAL_SERVER_ERROR', {
      message: `the disk grew, but the guest did not grow its filesystem (its next wake or boot does): ${message}`,
      cause: error,
    });
  }
}
