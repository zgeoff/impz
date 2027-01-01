import type { AgentDial } from '../../core/drivers/vm/types';
import { createVsockDial } from '../../vm/backends/firecracker/create-vsock-dial';

// A dial to the unix socket that a stub agent listens on in place of a VM's vsock socket.
export function dialStubAgent(socketPath: string): AgentDial {
  return createVsockDial({ vsockSocket: socketPath });
}
