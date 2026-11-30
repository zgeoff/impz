import {
  FRAME_TYPES,
  RequestSchema,
  encodeAgentMessage,
  encodeJsonFrame,
} from '@impz/agent-protocol';

// The frame that asks the agent to power the guest off, as impd sends it. The arm64 smoke boot
// pipes it to the guest's vsock port, because QEMU has no UDS bridge as Firecracker does.
export function writeShutdownRequest(): void {
  process.stdout.write(
    encodeJsonFrame(FRAME_TYPES.request, encodeAgentMessage(RequestSchema, { op: 'shutdown' })),
  );
}

if (import.meta.main) {
  writeShutdownRequest();
}
