import type { ImpRecord } from '../../../platform/db/list-imps';
import type { VmDriver } from '../../drivers/vm/types';
import { buildFirecrackerHandle } from '../../drivers/vm/vm-handle';
import { dialImpAgent } from '../../uses/dial-imp-agent';
import type { StopNotice } from './types';

// The guest that the parts around a stop may dial. Null when the imp runs no guest that answers.
export async function readStopGuest(
  vms: Pick<VmDriver, 'dialAgent' | 'probeAgent'>,
  imp: ImpRecord,
  signal: AbortSignal,
): Promise<StopNotice['guest']> {
  if (imp.state !== 'running' || imp.vmId === null) {
    return null;
  }

  const ready = await vms.probeAgent(buildFirecrackerHandle(imp.vmId), 1000).catch(() => false);

  if (!ready) {
    return null;
  }

  return {
    vmId: imp.vmId,
    dial: () => {
      signal.throwIfAborted();

      return dialImpAgent(vms, imp).connect(1024, signal);
    },
  };
}
