import { ERROR_STATUS_MAP } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Log } from '../../../core/tables/types';
import { MOVE_TICKET_HEADER } from '../peers/build-ticket-header';
import { createEndWatchedStream } from '../peers/create-end-watched-stream';
import { parsePeerClaim } from '../peers/parse-peer-claim';
import type { PeerSigner } from '../peers/peer-signer';
import { readBoundedBody } from '../peers/read-bounded-body';
import { signPeerAnswer } from '../peers/sign-peer-answer';
import { signPeerStream } from '../peers/sign-peer-stream';
import { findSigningKey } from '../trust/find-signing-key';
import { isContentDigestMatching } from '../trust/is-content-digest-matching';
import type { PeerRead, SignedMessage } from '../trust/types';
import { NO_TICKET, PEER_CALL_PREFIX, PEER_READS } from './constants';
import type { TicketResponder } from './create-ticket-responder';
import type { SignedCall } from './types';

// a call's body is a small JSON input, far below this
const MAX_PEER_BODY_BYTES = 5 * 1024 * 1024;
const BLOB_HEX = /^[a-f\d]{64}$/u;
const REST_RANGE = /^bytes=(?<from>\d{1,15})-$/u;

interface PeerCallRecord {
  readonly step: string;

  // the name that this host trusts the caller under
  readonly host: string;
  readonly startedAtMs: number;
}

export interface PeerHandlerDeps {
  readonly tickets: TicketResponder;
  readonly signer: PeerSigner;

  // where peers call this host, which each call is signed for
  readonly readPeerUrl: () => Promise<string | Refused>;
  readonly isPeerAddress: (address: string) => boolean;
  readonly readTrustEnd: (issuer: string) => PeerRead;

  // writes one audit row of a call, with the refusal or the error it ended in, or null
  readonly recordCall: (call: PeerCallRecord, failure: unknown) => void;
  readonly nowMs: () => number;
  readonly log: Log;
}

// A request that a trusted key signed, which nothing else has checked yet
interface Verified {
  readonly request: Request;
  readonly message: SignedMessage;
  readonly call: SignedCall;
  readonly host: string;
}

interface Answered {
  readonly response: Response;

  // the refusal or the error that the call ended in
  readonly failure: unknown;
}

// Answers the signed calls and reads of other hosts under /move/. A request from outside the tailnet,
// or one that no trusted key signed, gets an unsigned refusal. Every later answer is signed.
export function createPeerHandler(deps: PeerHandlerDeps) {
  const verify = async (request: Request, address: string): Promise<Verified | Refused> => {
    if (!deps.isPeerAddress(address)) {
      return buildRefused('FORBIDDEN', 'moves come only over the tailnet');
    }

    const parsed = parsePeerClaim(request.headers);

    if (parsed.kind === 'refused') {
      return buildRefused('UNAUTHORIZED', parsed.message);
    }

    const peerUrl = await deps.readPeerUrl();

    if (isRefused(peerUrl)) {
      return peerUrl;
    }

    const claim = parsed.claim;

    // never the URL the server saw, which a proxy in front of it can rewrite; the href keeps an
    // empty query, a bare "?", which the search of a URL drops
    const requested = new URL(request.url);
    const targetUri = new URL(requested.href.slice(requested.origin.length), peerUrl).toString();

    const message = { method: request.method, targetUri, headers: request.headers };

    const issuer = await deps.signer.readIssuer(claim.issuer);

    const key = findSigningKey(
      { message, request: null, input: claim.input, signature: claim.signature },
      issuer?.keys ?? [],
    );

    if (issuer === null || key === null) {
      return buildRefused('UNAUTHORIZED', 'no trusted key signed this request');
    }

    return {
      request,
      message,
      host: issuer.name,
      call: {
        issuer: claim.issuer,
        keyX: key.x,
        nonce: claim.nonce,
        createdAtMs: claim.createdAtMs,
      },
    };
  };

  const signWhole = (verified: Verified, response: Response): Promise<Response> =>
    signPeerAnswer(deps.signer, verified.message, response);

  const answerCall = async (verified: Verified, step: string): Promise<Answered> => {
    const body = await readBoundedBody(verified.request, MAX_PEER_BODY_BYTES);

    if (body === null) {
      return refuse(buildRefused('PAYLOAD_TOO_LARGE', 'the request body is over the body limit'));
    }

    if (!isContentDigestMatching(verified.request.headers.get('content-digest'), body)) {
      return refuse(buildRefused('BAD_REQUEST', 'the body does not match its Content-Digest'));
    }

    const answer = await deps.tickets.respond(step, verified.call, parseJson(body));

    if (answer === null) {
      return refuse(buildRefused('NOT_FOUND', 'no such move step'));
    }

    return isRefused(answer) ? refuse(answer) : { response: Response.json(answer), failure: null };
  };

  const answerIndex = async (verified: Verified, ticket: string): Promise<Answered> => {
    const index = await deps.tickets.readIndex(ticket, verified.call);

    return isRefused(index) ? refuse(index) : { response: Response.json(index), failure: null };
  };

  // Signs the answer from the digest that the route names, before a byte of the body is read. The
  // body ends when trust in the reader does.
  const answerBlob = async (
    verified: Verified,
    ticket: string,
    hex: string,
  ): Promise<Response | Refused> => {
    const fromByte = parseRange(verified.request.headers.get('range'));

    if (fromByte === null || !BLOB_HEX.test(hex)) {
      return buildRefused('BAD_REQUEST', 'this host reads a file whole, or from one byte on');
    }

    const trust = deps.readTrustEnd(verified.call.issuer);

    try {
      const body = await deps.tickets.openBlob(ticket, verified.call, {
        digest: `sha256:${hex}`,
        fromByte,
      });

      if (isRefused(body)) {
        trust.end();

        return body;
      }

      const watched = createEndWatchedStream(toByteStream(body), { stop: trust });

      const response = new Response(watched, {
        status: fromByte === 0 ? 200 : 206,
        headers: { 'content-type': 'application/octet-stream' },
      });

      return signPeerStream(deps.signer, verified.message, response, hex);
    } catch (error) {
      trust.end();
      throw error;
    }
  };

  const answerRead = async (verified: Verified, path: string): Promise<Answered> => {
    const ticket = verified.request.headers.get(MOVE_TICKET_HEADER);

    if (ticket === null) {
      return refuse(NO_TICKET);
    }

    if (path === PEER_READS.index) {
      return answerIndex(verified, ticket);
    }

    const answer = await answerBlob(verified, ticket, path.slice(PEER_READS.blobPrefix.length));

    return isRefused(answer) ? refuse(answer) : { response: answer, failure: null };
  };

  const answer = async (verified: Verified, step: string | null): Promise<Response> => {
    const path = new URL(verified.request.url).pathname;

    const record: PeerCallRecord = {
      step: step ?? 'fetch',
      host: verified.host,
      startedAtMs: deps.nowMs(),
    };

    try {
      const answered = await (step === null
        ? answerRead(verified, path)
        : answerCall(verified, step));

      deps.recordCall(record, answered.failure);

      // the answer to a read of a file carries its signature already
      return answered.response.headers.has('signature')
        ? answered.response
        : await signWhole(verified, answered.response);
    } catch (error) {
      deps.recordCall(record, error);

      deps.log.error('the call {step} of {host} failed: {error}', {
        step: record.step,
        host: verified.host,
        error: getErrorMessage(error),
      });

      const refused = buildRefused('INTERNAL_SERVER_ERROR', 'this host failed; read its log');

      return signWhole(verified, toResponse(refused));
    }
  };

  return async (request: Request, address: string): Promise<Response> => {
    const step = pickStep(request);

    if (step === undefined) {
      return Response.json({ error: 'not found' }, { status: 404 });
    }

    const verified = await verify(request, address);

    return isRefused(verified) ? toResponse(verified) : answer(verified, step);
  };
}

export type PeerHandler = ReturnType<typeof createPeerHandler>;

function refuse(refused: Refused): Answered {
  return { response: toResponse(refused), failure: refused };
}

// a refusal goes out whole, because the other host acts on its code
function toResponse(refused: Refused): Response {
  return Response.json(refused, { status: ERROR_STATUS_MAP[refused.code] ?? 409 });
}

function parseJson(body: Uint8Array): unknown {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body));

    return value;
  } catch {
    return undefined;
  }
}

function parseRange(header: string | null): number | null {
  if (header === null) {
    return 0;
  }

  const from = REST_RANGE.exec(header)?.groups?.['from'];

  return from === undefined ? null : Number(from);
}

function toByteStream(body: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const chunks = body[Symbol.asyncIterator]();

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = await chunks.next();

      if (next.done === true) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    cancel: async () => {
      await chunks.return?.();
    },
  });
}

// The step that a request asks for, null for a read of a file, and undefined for neither
function pickStep(request: Request): string | null | undefined {
  const path = new URL(request.url).pathname;

  if (request.method === 'GET') {
    return path === PEER_READS.index || path.startsWith(PEER_READS.blobPrefix) ? null : undefined;
  }

  return request.method === 'POST' ? path.slice(PEER_CALL_PREFIX.length) : undefined;
}
