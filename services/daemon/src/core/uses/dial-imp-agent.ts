import type { AgentDial, VmDriver } from '../drivers/vm/types';
import { buildFirecrackerHandle } from '../drivers/vm/vm-handle';

interface DialedImp {
  readonly name: string;
  readonly vmId: string | null;
}

// The imp's guest agent as its VM runs now. An imp with no VM gets a dial that refuses.
export function dialImpAgent(
  vms: Pick<VmDriver, 'dialAgent'>,
  imp: Readonly<DialedImp>,
): AgentDial {
  if (imp.vmId === null) {
    return { connect: () => Promise.reject(new Error(`${imp.name} has no VM to dial`)) };
  }

  return vms.dialAgent(buildFirecrackerHandle(imp.vmId));
}
