import { moveOpenContract } from '@impz/api';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement } from '@orpc/server';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import { toORPCError } from '../to-orpc-error';
import { isBodyMatching } from './is-body-matching';
import { peerHandlerOptions } from './peer-handler-options';
import { readBoundedBody } from './read-bounded-body';
import { readRoutedFailure } from './read-routed-failure';
import type { Verified } from './types';

interface OpenResponderDeps {
  readonly calls: Pick<MovePeerCalls, 'open'>;
  readonly now: () => number;

  // writes one audit row of the call, with the failure it ended in or null
  readonly record: (step: 'open', auth: Verified, startedAt: number, failure: unknown) => void;
}

// Answers a sender's call that opens a move over a set. It holds no ticket yet: the body's digest
// is checked first, and the request's nonce is claimed with the ticket that the call mints, so a
// body that was altered burns no nonce.
export function createOpenResponder(
  deps: Readonly<OpenResponderDeps>,
): (auth: Verified) => Promise<Response> {
  const base = implement(moveOpenContract).$context<{ readonly verified: Verified }>();

  const opener = base.use(async (options) => {
    try {
      return await options.next();
    } catch (error) {
      throw toORPCError(error);
    }
  });

  const handler = new OpenAPIHandler(
    base.router({
      open: opener.open.handler((options) =>
        deps.calls.open(
          options.context.verified.caller,
          {
            nonce: options.context.verified.claim.nonce,
            createdAtMs: options.context.verified.claim.createdAtMs,
          },
          options.input,
        ),
      ),
    }),
    peerHandlerOptions,
  );

  return async (auth) => {
    const startedAt = deps.now();

    try {
      const body = await readBoundedBody(auth.request);

      if (!isBodyMatching(auth.request, body)) {
        throw new MoveRequestError('BAD_REQUEST', 'the body does not match its Content-Digest');
      }

      // oRPC reads the body once, so it gets a request that holds the bytes that were checked
      const handled = await handler.handle(
        new Request(auth.request.url, {
          method: auth.request.method,
          headers: auth.request.headers,
          ...(body !== null && body.length > 0 && { body }),
        }),
        { context: { verified: auth } },
      );

      if (!handled.matched) {
        throw new MoveRequestError('NOT_FOUND', 'no such move step');
      }

      const failure = await readRoutedFailure(handled.response.clone());

      deps.record('open', auth, startedAt, failure);

      return handled.response;
    } catch (error) {
      deps.record('open', auth, startedAt, error);
      throw error;
    }
  };
}
