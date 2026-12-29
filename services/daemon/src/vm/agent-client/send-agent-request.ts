import type { JsonObject, JsonValue, MessageInitShape } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  PingSchema,
  ReidentifiedSchema,
  RequestSchema,
  ThawedSchema,
  decodeAgentMessage,
  decodeJsonPayload,
  encodeAgentMessage,
} from '@impz/agent-protocol';
import type { AgentFrame, ErrorResponse, Ping } from '@impz/agent-protocol';
import { requireWithin } from '../../platform/process/require-within';
import type { StartTimer } from '../../platform/process/start-timer';
import type { AgentDial } from '../imps-contract/agent-dial';
import { AgentError, openAgentConnection } from './agent-connection';
import type { AgentConnection } from './agent-connection';
import { AgentWaitError } from './agent-wait-error';
import { handleUnknownOp } from './build-agent-outdated-error';
import { parseAgentActivity } from './parse-agent-activity';
import type { AgentActivity } from './parse-agent-activity';

const CLAIM_TIMEOUT_MS = 5000;

// The agent waits up to 10 s for the guest to see a grown disk's new size, then resizes the root
// filesystem.
const GROW_TIMEOUT_MS = 20_000;

export type AgentRequest = MessageInitShape<typeof RequestSchema> & { readonly op: string };

export function requireNoAgentError(frame: AgentFrame): void {
  if (frame.type !== FRAME_TYPES.response) {
    return;
  }

  const payload = decodeJsonPayload(frame);

  if (!isJsonObject(payload) || !('error' in payload)) {
    return;
  }

  const error = decodeErrorResponse(payload).error;

  if (error !== undefined) {
    throw new AgentError(error.code, error.message, error.data);
  }
}

export function sendRequestFrame(connection: AgentConnection, request: AgentRequest): void {
  connection.sendJson(FRAME_TYPES.request, encodeAgentMessage(RequestSchema, request));
}

type RequestTimeout = number | (() => number);

export async function sendAgentRequest(
  dial: AgentDial,
  request: AgentRequest,
  timeoutMs: RequestTimeout = 5000,
  signal?: AbortSignal,
): Promise<JsonValue> {
  const connectMs = typeof timeoutMs === 'number' ? timeoutMs : timeoutMs();

  const connection = await openAgentConnection(dial, connectMs, signal);

  try {
    signal?.throwIfAborted();
    const responseMs = typeof timeoutMs === 'number' ? timeoutMs : timeoutMs();

    if (typeof timeoutMs !== 'number' && responseMs <= 0) {
      throw new AgentWaitError('the agent connection used the full request deadline');
    }

    sendRequestFrame(connection, request);

    const frame = await readFrameWithin(connection, {
      call: `${request.op} response`,
      timeoutMs: responseMs,
    });

    signal?.throwIfAborted();

    if (frame?.type !== FRAME_TYPES.response) {
      throw new Error(`agent ${request.op}: no response`);
    }

    requireNoAgentError(frame);

    return decodeJsonPayload(frame);
  } finally {
    connection.close();
  }
}

function decodeErrorResponse(payload: JsonObject): ErrorResponse {
  try {
    return decodeAgentMessage(ErrorResponseSchema, payload);
  } catch {
    const error = payload['error'];
    const bare = isJsonObject(error) ? { ...error, data: null } : error;

    return decodeAgentMessage(ErrorResponseSchema, { ...payload, error: bare ?? null });
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function sendPing(dial: AgentDial, timeoutMs: RequestTimeout = 2000): Promise<Ping> {
  const response = await sendAgentRequest(dial, { op: 'ping' }, timeoutMs);

  return decodeAgentMessage(PingSchema, response);
}

export interface Claim {
  readonly id: string;
  readonly hostname: string;
  readonly ip: string;
  readonly gw: string;
  readonly ip6: string | null;
  readonly gw6: string | null;
  readonly dns: readonly string[];
  readonly mac: string;
  readonly diskBytes: number;
  readonly unixMs: number;
  readonly seed: Uint8Array;
  readonly isIdentityReset: boolean;
}

export async function sendClaim(dial: AgentDial, claim: Readonly<Claim>): Promise<void> {
  const response = await sendAgentRequest(
    dial,
    {
      op: 'claim',
      claim: {
        id: claim.id,
        hostname: claim.hostname,
        ip: claim.ip,
        gw: claim.gw,
        ...(claim.ip6 !== null && { ip6: claim.ip6 }),
        ...(claim.gw6 !== null && { gw6: claim.gw6 }),
        dns: [...claim.dns],
        mac: claim.mac,
        diskBytes: claim.diskBytes,
        unixMs: claim.unixMs,
        seed: claim.seed,
        resetIdentity: claim.isIdentityReset,
      },
    },
    CLAIM_TIMEOUT_MS,
  );

  decodeAgentMessage(OKSchema, response);
}

// What a restore gives a guest that takes a new identity. The agent answers a repeat of the claim
// ID with its first answer.
export interface Reidentity {
  readonly claimId: string;
  readonly hostname: string;
  readonly machineId: string;
  readonly isHostKeyReset: boolean;
  readonly seed: Uint8Array;
}

// The agent allows ssh-keygen 30 s for new host keys, and ends every session before that.
const REIDENTIFY_TIMEOUT_MS = 45_000;

// Returns the boot ID that the agent reports from then on.
export async function sendReidentify(
  dial: AgentDial,
  identity: Readonly<Reidentity>,
): Promise<string> {
  const response = await sendAgentRequest(
    dial,
    {
      op: 'reidentify',
      reidentify: {
        claimId: identity.claimId,
        hostname: identity.hostname,
        machineId: identity.machineId,
        resetHostKeys: identity.isHostKeyReset,
        seed: identity.seed,
      },
    },
    REIDENTIFY_TIMEOUT_MS,
  ).catch(handleUnknownOp('reidentify'));

  return decodeAgentMessage(ReidentifiedSchema, response).bootId;
}

export async function sendShutdown(dial: AgentDial): Promise<void> {
  const response = await sendAgentRequest(dial, { op: 'shutdown' });

  decodeAgentMessage(OKSchema, response);
}

export async function sendActivity(
  dial: AgentDial,
  timeoutMs: RequestTimeout = 1000,
  signal?: AbortSignal,
): Promise<AgentActivity> {
  const response = await sendAgentRequest(dial, { op: 'activity' }, timeoutMs, signal);

  return parseAgentActivity(response);
}

export async function sendSessionKill(dial: AgentDial, session: string): Promise<void> {
  const response = await sendAgentRequest(dial, { op: 'session.kill', session }).catch(
    handleUnknownOp('sessions'),
  );

  decodeAgentMessage(OKSchema, response);
}

export async function sendResumed(dial: AgentDial, unixMs: number): Promise<void> {
  const response = await sendAgentRequest(dial, { op: 'resumed', unixMs });

  decodeAgentMessage(OKSchema, response);
}

export async function sendFreeze(dial: AgentDial, timeoutMs: number): Promise<void> {
  // The agent's answer waits for sync to flush the guest page cache.
  const response = await sendAgentRequest(dial, { op: 'freeze', timeoutMs }, timeoutMs);

  decodeAgentMessage(OKSchema, response);
}

export async function sendGrow(dial: AgentDial, diskBytes: number): Promise<void> {
  const response = await sendAgentRequest(dial, { op: 'grow', diskBytes }, GROW_TIMEOUT_MS).catch(
    handleUnknownOp('grow'),
  );

  decodeAgentMessage(OKSchema, response);
}

export async function sendThaw(dial: AgentDial): Promise<void> {
  const response = await sendAgentRequest(dial, { op: 'thaw' });

  decodeAgentMessage(OKSchema, response);
}

export async function sendThawProof(dial: AgentDial): Promise<'held' | 'expired' | 'unknown'> {
  const response = await sendAgentRequest(dial, { op: 'thaw' });

  const held = decodeAgentMessage(ThawedSchema, response).freezeHeld;

  if (held === undefined) {
    return 'unknown';
  }

  return held ? 'held' : 'expired';
}

interface FrameWait {
  readonly call: string;
  readonly timeoutMs: number;
  readonly startTimer?: StartTimer;
}

export function readFrameWithin(
  connection: AgentConnection,
  wait: Readonly<FrameWait>,
): Promise<AgentFrame | null> {
  return requireWithin(
    connection.next(),
    wait.timeoutMs,
    () => new AgentWaitError(`the agent sent no ${wait.call} within ${String(wait.timeoutMs)} ms`),
    wait.startTimer,
  );
}
