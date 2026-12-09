import { MoveCommitReplySchema, movePeerContract } from '@impz/api';
import { formatValidationIssues, readErrorStatus } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import {
  ORPCError,
  ResponseError,
  createORPCClient,
  createORPCErrorFromJson,
  isORPCErrorJson,
} from '@orpc/client';
import type { RouterContractClient } from '@orpc/contract';
import { ResponseValidationLinkPlugin } from '@orpc/contract/plugins';
import { OpenAPILink } from '@orpc/openapi/fetch';
import * as z from 'zod';
import type { ConnectMovePeer } from '../../imp-ops/moves/move-peer';
import { sendToPeer } from '../../imp-ops/moves/send-to-peer';
import type { PeerDeps } from '../../imp-ops/moves/send-to-peer';

type MovePeerClient = RouterContractClient<typeof movePeerContract>;

export function makeConnectMovePeer(deps: PeerDeps): ConnectMovePeer {
  return (target) => {
    const sendLinkRequest = async (request: Request): Promise<Response> => {
      const body = await request.text();

      const type = request.headers.get('content-type');

      return sendToPeer(deps, {
        peer: target.peer,
        path: new URL(request.url).pathname,
        ticket: target.ticket,
        issuer: target.issuer,
        init: {
          ...(body !== '' && { body }),
          signal: request.signal,
          extraHeaders: type === null ? {} : { 'content-type': type },
        },
      });
    };

    // The link joins the origin and a route as text, so a query string would take the route in.
    const base = new URL(target.peer);

    base.search = '';
    base.hash = '';

    const link = new OpenAPILink(movePeerContract, {
      origin: base.href,
      fetch: async (url, init) => {
        const answer = await sendLinkRequest(new Request(url, init));

        return readPeerAnswer(answer);
      },
      errorResponseBodyDecoder: decodePeerError,

      // The output schemas default each field an older target leaves out.
      plugins: [new ResponseValidationLinkPlugin(movePeerContract)],
    });

    const client: MovePeerClient = createORPCClient(link);

    return {
      offer: (offer, signal) => withPeerError('offer', () => client.offer(offer, { signal })),
      commit: () => withPeerError('commit', () => client.commit()),
      abort: async () => {
        try {
          const reply = await client.abort();

          return reply.isCommitted ? 'committed' : 'aborted';
        } catch (error) {
          if (error instanceof ORPCError && readErrorStatus(error) === 401) {
            return 'unknown-ticket';
          }

          // An older target answers the abort of a committed move with a 409 that holds the reply.
          const answered: unknown = error instanceof ORPCError ? error.data : null;
          const committed = MoveCommitReplySchema.safeParse(answered);

          if (committed.success && committed.data.isCommitted) {
            return 'committed';
          }

          throw toPeerError('abort', error);
        }
      },
    };
  };
}

// The link reads an answer below 400 as the call's reply, so a redirect that impd did not follow
// would pass for one. It reads an error body by its content type: text that is no JSON reaches
// the decoder as a file or a stream, and JSON that does not parse fails before the decoder runs.
async function readPeerAnswer(answer: Response): Promise<Response> {
  if (answer.status < 300) {
    return answer;
  }

  if (answer.status < 400) {
    await answer.body?.cancel();

    throw buildPeerError(
      { status: answer.status, body: undefined },
      { message: 'with a redirect that impd does not follow' },
    );
  }

  const text = await answer.text();

  return Response.json(parseErrorBody(text), { status: answer.status });
}

interface PeerAnswer {
  readonly status: number;
  readonly body: unknown;
}

interface PeerErrorDetail {
  readonly message: string;
  readonly data?: unknown;
}

function buildPeerError(answer: Readonly<PeerAnswer>, detail: Readonly<PeerErrorDetail>): Error {
  const response = { status: answer.status, headers: {}, body: answer.body };

  return new ORPCError('MOVE_PEER_ERROR', {
    message: detail.message,
    data: detail.data,
    cause: new ResponseError({ response }),
  });
}

function parseErrorBody(text: string): unknown {
  try {
    const body: unknown = JSON.parse(text);

    return body;
  } catch {
    return text;
  }
}

const PeerErrorBodySchema = z.looseObject({ error: z.string().optional() });

// impd's error body holds the oRPC error and, under `error`, its text. Any other error body, such
// as one a proxy wrote, becomes an error that keeps the answer's status and text.
function decodePeerError(body: unknown, answer: Readonly<{ status: number }>): Error {
  const parsed = PeerErrorBodySchema.safeParse(body);

  if (!parsed.success) {
    const text = typeof body === 'string' && body !== '' ? body : 'with no error text';

    return buildPeerError({ status: answer.status, body }, { message: text });
  }

  const { error: text, ...rest } = parsed.data;

  if (isORPCErrorJson(rest)) {
    const response = { status: answer.status, headers: {}, body };

    return createORPCErrorFromJson(rest, { cause: new ResponseError({ response }) });
  }

  return buildPeerError(
    { status: answer.status, body },
    { message: text ?? 'with no error text', data: rest },
  );
}

async function withPeerError<T>(procedure: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw toPeerError(procedure, error);
  }
}

function toPeerError(procedure: string, error: unknown): Error {
  if (!(error instanceof ORPCError)) {
    return error instanceof Error ? error : new Error(getErrorMessage(error));
  }

  const status = readErrorStatus(error);
  const issues = error.code === 'BAD_REQUEST' ? formatValidationIssues(error.data) : '';

  return new Error(
    `${procedure}: the target answered ${String(status)} ${error.message}${issues}`,
    { cause: error },
  );
}
