import { MOVE_RECEIVE_PATH, movePeerContract } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { ORPCError, implement, onError } from '@orpc/server';
import { match } from 'ts-pattern';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import type { CheckedTicket } from '../../imp-ops/moves/require-move-ticket';
import type { ApiAudit, AuditedImp } from '../../platform/audit/api-audit';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { ERROR_STATUS_MAP } from '../error-status-map';
import { toORPCError } from '../to-orpc-error';
import { withInternalErrors } from '../with-internal-errors';

export interface MovePeerHandler {
  readonly respond: (request: Request, peer: string | null) => Promise<Response>;
}

interface MovePeerHandlerDeps {
  readonly calls: MovePeerCalls;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
}

interface MovePeerContext {
  readonly request: Request;
  readonly peer: string | null;
}

export function createMovePeerHandler(deps: MovePeerHandlerDeps): MovePeerHandler {
  const withTicket = async <T>(
    step: string,
    context: MovePeerContext,
    call: (checked: CheckedTicket) => T | PromiseLike<T>,
  ): Promise<T> => {
    const startedAt = deps.now();
    const found: { checked: CheckedTicket | null } = { checked: null };

    const record = (failure: unknown) => {
      deps.audit.record(
        {
          procedure: `move.${step}`,
          actor: { kind: 'tailnet', display: `move from ${context.peer ?? 'unknown'}` },
          imp: toTicketImp(found.checked),
          startedAt,
        },
        failure,
      );
    };

    try {
      if (context.peer === null || !deps.calls.ranges.isAllowed(context.peer)) {
        throw new MoveRequestError('FORBIDDEN', 'moves come only over the tailnet');
      }

      found.checked = await deps.calls.requireTicket(context.request);

      const result = await call(found.checked);

      record(null);

      return result;
    } catch (error) {
      record(error);
      throw error;
    }
  };

  const base = implement(movePeerContract).$context<MovePeerContext>();

  const peer = base.use(async (options) => {
    try {
      return await withTicket(options.path.join('.'), options.context, (checked) =>
        options.next({ context: { checked } }),
      );
    } catch (error) {
      throw toORPCError(error);
    }
  });

  // the middleware is on each procedure already, and a router of `peer` would add it again
  const router = base.router({
    offer: peer.offer.handler((options) => deps.calls.offer(options.input)),
    commit: peer.commit.handler((options) => deps.calls.commit(options.context.checked)),
    abort: peer.abort.handler((options) => deps.calls.abort(options.context.checked)),
  });

  const handler = new OpenAPIHandler(router, {
    errorStatusMap: { ...ERROR_STATUS_MAP },
    errorResponseBodyEncoder: encodePeerError,
    interceptors: [
      onError((failure) => {
        if (!(failure instanceof ORPCError)) {
          getImpdLogger('move').error('{error}', { error: getErrorMessage(failure) });
        }
      }),
    ],
    clientInterceptors: [
      (call) =>
        withInternalErrors(
          () => call.next(),
          (failure) => {
            getImpdLogger('move').error('{error}', { error: getErrorMessage(failure) });
          },
        ),
    ],
  });

  const respondReceive = async (context: MovePeerContext): Promise<Response> => {
    try {
      const received = await withTicket('receive', context, (checked) =>
        deps.calls.receive(checked, context.request),
      );

      return match(received)
        .with({ kind: 'part' }, (sent) => Response.json({ part: sent.part }, { status: 202 }))
        .with({ kind: 'receipt' }, (sent) => Response.json(sent.receipt))
        .exhaustive();
    } catch (error) {
      const failure = toPeerError(error);

      return Response.json(encodePeerError(failure), {
        status: ERROR_STATUS_MAP[failure.code] ?? 500,
      });
    }
  };

  return {
    respond: async (request, peerAddress) => {
      const context = { request, peer: peerAddress };

      if (request.method === 'POST' && new URL(request.url).pathname === MOVE_RECEIVE_PATH) {
        return respondReceive(context);
      }

      const handled = await handler.handle(request, { context });

      return handled.matched
        ? handled.response
        : Response.json({ error: 'not found' }, { status: 404 });
    },
  };
}

// An older source reads only the text under `error`.
// the imp the ticket names, read before the step ran; a move carries no project
function toTicketImp(checked: Readonly<CheckedTicket> | null): AuditedImp | null {
  return checked === null
    ? null
    : { id: checked.row.imp_id, project: null, name: checked.row.name };
}

function encodePeerError(error: ORPCError<string, unknown>): unknown {
  return { ...error.toJSON(), error: error.message };
}

function toPeerError(error: unknown): ORPCError<string, unknown> {
  const converted = toORPCError(error);

  if (converted instanceof ORPCError) {
    return new ORPCError(String(converted.code), {
      message: converted.message,
      data: converted.data,
      cause: converted.cause,
    });
  }

  getImpdLogger('move').error('{error}', { error: getErrorMessage(error) });

  return new ORPCError('INTERNAL_SERVER_ERROR', { message: getErrorMessage(error) });
}
