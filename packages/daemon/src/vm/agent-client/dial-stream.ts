import { FRAME_TYPES } from '@impz/agent-protocol';
import type { AgentDial } from '../imps-contract/agent-dial';
import { openAgentConnection } from './agent-connection';
import type { AgentConnection } from './agent-connection';
import { handleUnknownOp } from './build-agent-outdated-error';
import type { AgentFeature } from './build-agent-outdated-error';
import { readFrameWithin, requireNoAgentError, sendRequestFrame } from './send-agent-request';
import type { AgentRequest } from './send-agent-request';

export interface DialTarget {
  readonly network: 'tcp' | 'unix';
  readonly address: string;
}

export type DialEvent =
  | { readonly type: 'data'; readonly data: Uint8Array }
  | { readonly type: 'eof' };

export interface DialStream {
  readonly write: (data: Uint8Array) => void;
  readonly drained: () => Promise<void>;
  readonly end: () => void;
  readonly events: () => AsyncGenerator<DialEvent, void, undefined>;
  readonly close: () => void;
}

// Longer than the agent's own 5 s connect timeout, so the agent's DIAL_FAILED arrives first.
const DIAL_ANSWER_TIMEOUT_MS = 10_000;

export function openDialStream(
  dial: AgentDial,
  target: Readonly<DialTarget>,
  answerTimeoutMs = DIAL_ANSWER_TIMEOUT_MS,
): Promise<DialStream> {
  return openRelayStream(dial, { op: 'dial', ...target }, 'ssh', answerTimeoutMs);
}

export async function openRelayStream(
  dial: AgentDial,
  request: AgentRequest,
  feature: AgentFeature,
  answerTimeoutMs: number,
): Promise<DialStream> {
  const connection = await openAgentConnection(dial);

  try {
    sendRequestFrame(connection, request);

    const answer = await readFrameWithin(connection, {
      call: `${request.op} answer`,
      timeoutMs: answerTimeoutMs,
    });

    if (answer?.type !== FRAME_TYPES.response) {
      throw new Error(`agent closed the ${request.op} connection before it answered`);
    }

    requireNoAgentError(answer);
  } catch (error) {
    connection.close();

    return handleUnknownOp(feature)(error);
  }

  return {
    write: (data) => {
      connection.send(FRAME_TYPES.stdin, data);
    },
    drained: connection.drained,
    end: () => {
      connection.send(FRAME_TYPES.stdinEof);
    },
    events: () => readDialEvents(connection),
    close: connection.close,
  };
}

async function* readDialEvents(
  connection: AgentConnection,
): AsyncGenerator<DialEvent, void, undefined> {
  for (;;) {
    const frame = await connection.next();

    if (frame === null) {
      return;
    }

    if (frame.type === FRAME_TYPES.stdout) {
      yield { type: 'data', data: frame.payload };
    } else if (frame.type === FRAME_TYPES.stdoutEof) {
      yield { type: 'eof' };
    }
  }
}
