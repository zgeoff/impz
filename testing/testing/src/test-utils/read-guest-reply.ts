import type { MessageInitShape } from '@bufbuild/protobuf';
import { FRAME_TYPES, RequestSchema, encodeAgentMessage } from '@impz/agent-protocol';
import type { AgentFrame } from '@impz/agent-protocol';
import { openAgentConnection } from '@impz/daemon/host/vm/agent-client/agent-connection';
import { dialStubAgent } from '@impz/daemon/test-utils/vm/dial-stub-agent';
import invariant from 'tiny-invariant';

export async function readGuestReply(
  vsockSocket: string,
  request: MessageInitShape<typeof RequestSchema>,
): Promise<AgentFrame> {
  const connection = await openAgentConnection(dialStubAgent(vsockSocket));

  try {
    connection.sendJson(FRAME_TYPES.request, encodeAgentMessage(RequestSchema, request));

    const frame = await connection.next();

    invariant(frame !== null, 'the guest closed without a reply');

    return frame;
  } finally {
    connection.close();
  }
}
