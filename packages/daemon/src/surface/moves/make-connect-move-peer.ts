import { MoveCommitReplySchema, movePeerContract } from '@impz/api';
import { readErrorStatus } from '@impz/client';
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
        init: {
          ...(body !== '' && { body }),
          signal: request.signal,
          extraHeaders: type === null ? {} : { 'content-type': type },
        },
      });
    };

    const link = new OpenAPILink(movePeerContract, {
      origin: target.peer,
      fetch: (url, init) => sendLinkRequest(new Request(url, init)),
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

const PeerErrorBodySchema = z.looseObject({ error: z.string().optional() });

// impd's error body holds the oRPC error and, under `error`, its text. Any other error body, such
// as one a proxy wrote, becomes an error that keeps the answer's status and text.
function decodePeerError(body: unknown, answer: Readonly<{ status: number }>): Error {
  const response = { status: answer.status, headers: {}, body };

  const cause = new ResponseError({ response });

  const parsed = PeerErrorBodySchema.safeParse(body);

  if (!parsed.success) {
    const text = typeof body === 'string' && body !== '' ? body : 'with no error text';

    return new ORPCError('MOVE_PEER_ERROR', { message: text, cause });
  }

  const { error: text, ...rest } = parsed.data;

  if (isORPCErrorJson(rest)) {
    return createORPCErrorFromJson(rest, { cause });
  }

  return new ORPCError('MOVE_PEER_ERROR', {
    message: text ?? 'with no error text',
    data: rest,
    cause,
  });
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

  return new Error(`${procedure}: the target answered ${String(status)} ${error.message}`, {
    cause: error,
  });
}
