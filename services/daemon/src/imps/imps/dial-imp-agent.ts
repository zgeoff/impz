import type { ImpRecord } from '../../platform/db/list-imps';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import type { VmRuntime } from '../../vm/runtime/vm-runtime';
import { findImpHandle } from './find-imp-handle';

// The imp's guest agent as its VM runs now. An imp with no VM gets a dial that refuses.
export function dialImpAgent(
  vms: Pick<VmRuntime, 'dialAgent'>,
  imp: Readonly<Pick<ImpRecord, 'name' | 'vmId'>>,
): AgentDial {
  const handle = findImpHandle(imp);

  if (handle === null) {
    return { connect: () => Promise.reject(new Error(`${imp.name} has no VM to dial`)) };
  }

  return vms.dialAgent(handle);
}
