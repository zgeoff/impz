import { MOVE_RECEIVE_PATH } from '@impz/api';
import { sendLongRequest } from '../../platform/process/send-long-request';
import type { StartTimer } from '../../platform/process/start-timer';
import { MOVE_TICKET_HEADER } from './build-ticket-header';
import type { PeerSigner } from './peer-signer';
import { readPeerResponse } from './read-peer-response';
import { signPeerRequest } from './sign-peer-request';

export interface PeerDeps {
  readonly startPeerDeadline?: StartTimer;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly signer: PeerSigner;
}

interface PeerRequest {
  // a request signs the digest of its body, so the body is whole bytes
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

// Bun gives up on a silent answer after 360 s, but a part and the finish wait
// on the target's disk for longer, so each request carries its own deadline.
const PEER_DEADLINES_MS = {
  stream: 60 * 60 * 1000,
  control: 10 * 60 * 1000,
} as const;

interface SendToPeerOptions {
  readonly peer: string;
  readonly path: string;
  readonly ticket: string;

  // the issuer of the host that answers; an answer signed by any other is a failure
  readonly issuer: string;
  readonly init?: PeerRequest;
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

  const durationMs =
    path === MOVE_RECEIVE_PATH ? PEER_DEADLINES_MS.stream : PEER_DEADLINES_MS.control;

  const sentHeaders = signPeerRequest(deps.signer, {
    url,
    headers: { ...extraHeaders, [MOVE_TICKET_HEADER]: options.ticket },
    bytes,
  });

  // A followed redirect could send the ticket to another host.
  const response = await sendLongRequest(
    url,
    {
      method: 'POST',
      redirect: 'manual',
      headers: sentHeaders,
      ...(bytes !== undefined && { body: bytes }),
      ...(signal !== undefined && { signal }),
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

  return readPeerResponse(deps.signer, {
    path,
    issuer: options.issuer,
    request: { method: 'POST', targetUri: url, headers: new Headers(sentHeaders) },
    response,
  });
}
