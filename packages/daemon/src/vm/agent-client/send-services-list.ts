import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  FRAME_TYPES,
  LogCursorSchema,
  OKSchema,
  ServicesListSchema,
  decodeAgentMessage,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import type { LogCursor, ServiceDefSchema, ServicesList } from '@impz/agent-protocol';
import type { AgentDial } from '../imps-contract/agent-dial';
import { openAgentConnection } from './agent-connection';
import type { AgentConnection } from './agent-connection';
import { handleUnknownOp } from './build-agent-outdated-error';
import {
  readFrameWithin,
  requireNoAgentError,
  sendAgentRequest,
  sendRequestFrame,
} from './send-agent-request';

// The agent waits up to 5 s after SIGTERM before it sends SIGKILL, and a restart then starts the
// service again.
const STOP_TIMEOUT_MS = 15_000;
const LOGS_START_TIMEOUT_MS = 5000;

export async function sendServicesList(dial: AgentDial, timeoutMs?: number): Promise<ServicesList> {
  const response = await sendAgentRequest(dial, { op: 'services.list' }, timeoutMs);

  return decodeAgentMessage(ServicesListSchema, response);
}

type ServiceDefInit = MessageInitShape<typeof ServiceDefSchema>;

export async function sendServicesAdd(
  dial: AgentDial,
  def: ServiceDefInit,
  replace: boolean,
): Promise<void> {
  const response = await sendAgentRequest(
    dial,
    { op: 'services.add', def, ...(replace && { replace }) },
    STOP_TIMEOUT_MS,
  ).catch(handleUnknownOp('services'));

  decodeAgentMessage(OKSchema, response);
}

export async function sendServicesRemove(dial: AgentDial, service: string): Promise<void> {
  const response = await sendAgentRequest(
    dial,
    { op: 'services.remove', service },
    STOP_TIMEOUT_MS,
  ).catch(handleUnknownOp('services'));

  decodeAgentMessage(OKSchema, response);
}

export async function sendServicesRestart(dial: AgentDial, service: string): Promise<void> {
  const response = await sendAgentRequest(
    dial,
    { op: 'services.restart', service },
    STOP_TIMEOUT_MS,
  ).catch(handleUnknownOp('services'));

  decodeAgentMessage(OKSchema, response);
}

export interface ServiceLogRequest {
  readonly service: string;
  readonly lines: number;
  readonly follow: boolean;
  readonly cursor?: LogCursor | undefined;
}

export type ServiceLogChunk =
  | { readonly kind: 'data'; readonly data: Uint8Array }
  | { readonly kind: 'cursor'; readonly cursor: LogCursor };

export interface ServiceLogStream {
  readonly chunks: () => AsyncGenerator<ServiceLogChunk, void, undefined>;
  readonly close: () => void;
}

export async function openServiceLogStream(
  dial: AgentDial,
  request: Readonly<ServiceLogRequest>,
  startTimeoutMs = LOGS_START_TIMEOUT_MS,
): Promise<ServiceLogStream> {
  const connection = await openAgentConnection(dial);

  try {
    sendRequestFrame(connection, {
      op: 'services.logs',
      service: request.service,
      lines: request.lines,
      follow: request.follow,
      ...(request.cursor !== undefined && { cursor: request.cursor }),
    });

    const first = await readFrameWithin(connection, {
      call: 'services.logs start',
      timeoutMs: startTimeoutMs,
    });

    if (first === null) {
      throw new Error('agent closed the log connection before it answered');
    }

    requireNoAgentError(first);
    decodeMessageFrame(OKSchema, first);
  } catch (error) {
    connection.close();

    return handleUnknownOp('services')(error);
  }

  return {
    chunks: () => readLogChunks(connection),
    close: connection.close,
  };
}

async function* readLogChunks(
  connection: AgentConnection,
): AsyncGenerator<ServiceLogChunk, void, undefined> {
  for (;;) {
    const frame = await connection.next();

    if (frame === null || frame.type === FRAME_TYPES.stdoutEof) {
      return;
    }

    if (frame.type === FRAME_TYPES.stdout) {
      yield { kind: 'data', data: frame.payload };
    } else if (frame.type === FRAME_TYPES.cursor) {
      yield {
        kind: 'cursor',
        cursor: decodeMessageFrame(LogCursorSchema, frame),
      };
    }
  }
}
