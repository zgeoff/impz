import { sendLongRequest } from '../../../platform/process/send-long-request';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import type { StartTimer } from '../../../platform/process/start-timer';
import type { PeerRead } from '../trust/types';
import { buildTicketHeader } from './build-ticket-header';
import type { PeerSigner } from './peer-signer';
import { readPeerResponse } from './read-peer-response';
import { readPeerStream } from './read-peer-stream';
import { signPeerRequest } from './sign-peer-request';

export interface PeerDeps {
  readonly startPeerDeadline?: StartTimer;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly signer: PeerSigner;
  readonly readTrustEnd?: (issuer: string) => PeerRead;
}

interface PeerRequest {
  // a request signs the digest of its body, so the body is whole bytes
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
  readonly extraHeaders?: Readonly<Record<string, string>>;

  // how long the target may stay silent; a longer wait fails the request
  readonly deadlineMs?: number;
}

// Bun gives up on a silent answer after 360 s, but a call may wait on the peer's disk for longer,
// so each request carries its own deadline.
const PEER_CONTROL_DEADLINE_MS = 10 * 60 * 1000;

// the whole blob, or the rest of one from the byte that the request names
const STREAM_STATUSES: ReadonlySet<number> = new Set([200, 206]);

// A read that streams its answer: the sha256 of the blob it names, and how long the connection may
// stay silent, before the answer and between its chunks
interface PeerStream {
  readonly sha256Hex: string;
  readonly idleMs: number;
}

interface SendToPeerOptions {
  // POST unless the request says otherwise
  readonly method?: 'GET' | 'POST';
  readonly peer: string;
  readonly path: string;

  // the ticket that a call on a minted move presents; a call that opens one has none
  readonly ticket?: string;

  // the issuer of the host that answers; an answer signed by any other is a failure
  readonly issuer: string;
  readonly init?: PeerRequest;

  // A 200 or 206 answer to this request streams, and is checked against the blob's digest before its first
  // byte. Any other answer is read whole, as in a request that names no stream.
  readonly stream?: PeerStream;
}

// Signs the request with this host's key, sends it, and returns the answer only when the expected
// issuer signed it for exactly this request and its digest matches its body. Any other answer,
// whatever its status, throws an error that names what was missing.
export async function sendToPeer(deps: PeerDeps, options: SendToPeerOptions): Promise<Response> {
  const path = options.path;
  const init = options.init;
  const extraHeaders = init?.extraHeaders;
  const body = init?.body;
  const signal = init?.signal;

  const url = new URL(path, options.peer).toString();

  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const method = options.method ?? 'POST';
  const durationMs = init?.deadlineMs ?? options.stream?.idleMs ?? PEER_CONTROL_DEADLINE_MS;

  const sentHeaders = signPeerRequest(deps.signer, {
    method,
    url,
    headers: {
      ...extraHeaders,
      ...(options.ticket !== undefined && buildTicketHeader(options.ticket)),
    },
    bytes,
  });

  // The answer's body outlives the request's deadline, so a stalled stream ends the request itself.
  const stop = new AbortController();

  // A followed redirect could send the ticket to another host.
  const response = await sendLongRequest(
    url,
    {
      method,
      redirect: 'manual',
      headers: sentHeaders,
      ...(bytes !== undefined && { body: bytes }),
      signal: signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]),
    },
    {
      deadline: {
        delayMs: durationMs,
        buildError: () =>
          new Error(`${path}: the target sent no answer in ${String(durationMs / 60_000)} minutes`),
      },
      ...(deps.startPeerDeadline !== undefined && { startTimer: deps.startPeerDeadline }),
      ...(deps.fetch !== undefined && { send: deps.fetch }),
    },
  );

  const answer = {
    path,
    issuer: options.issuer,
    request: { method, targetUri: url, headers: new Headers(sentHeaders) },
    response,
  };

  if (options.stream === undefined || !STREAM_STATUSES.has(response.status)) {
    const expired = Promise.withResolvers<never>();

    // the request's deadline ended with its headers, so a body that stalls needs its own
    const cancel = (deps.startPeerDeadline ?? startRealTimer)(() => {
      const error = new Error(
        `${path}: the target sent no body in ${String(durationMs / 60_000)} minutes`,
      );

      stop.abort(error);
      expired.reject(error);
    }, durationMs);

    try {
      return await Promise.race([
        readPeerResponse(deps.signer, { ...answer, signal: method === 'GET' ? signal : undefined }),
        expired.promise,
      ]);
    } finally {
      cancel();
    }
  }

  return readPeerStream(deps.signer, {
    ...answer,
    sha256Hex: options.stream.sha256Hex,
    idle: {
      delayMs: options.stream.idleMs,
      startTimer: deps.startPeerDeadline ?? startRealTimer,
      abort: (error) => {
        stop.abort(error);
      },
    },
  });
}
