import { movePeerContract } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement } from '@orpc/server';
import { match } from 'ts-pattern';
import { findSigningKey } from '../../identity/trust/find-signing-key';
import type { SetReads } from '../../imp-ops/artifact-sets/create-set-reads';
import { readTicketHeader } from '../../imp-ops/moves/build-ticket-header';
import type { SendCalls } from '../../imp-ops/moves/create-send-tickets';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from '../../imp-ops/moves/move-header';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import type { PeerSigner } from '../../imp-ops/moves/peer-signer';
import type { CheckedTicket } from '../../imp-ops/moves/require-move-ticket';
import { signPeerAnswer } from '../../imp-ops/moves/sign-peer-answer';
import type {
  CheckedSendTicket,
  PartRequest,
  PeerCaller,
  PeerStep,
  SendCall,
  SetReader,
} from '../../imp-ops/moves/types';
import type { ApiAudit, AuditedImp } from '../../platform/audit/api-audit';
import { buildHostPrincipal } from '../../platform/principal/build-host-principal';
import { decide } from '../../platform/principal/decide';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { ERROR_STATUS_MAP } from '../error-status-map';
import { toORPCError } from '../to-orpc-error';
import { withInternalErrors } from '../with-internal-errors';
import { describeExpiry } from './describe-expiry';
import { describeNonceRefusal } from './describe-nonce-refusal';
import { encodePeerError } from './encode-peer-error';
import { isBodyMatching } from './is-body-matching';
import { isSendCallAllowed } from './is-send-call-allowed';
import { parsePeerClaim } from './parse-peer-claim';
import type { PeerClaim } from './parse-peer-claim';
import { readBoundedBody } from './read-bounded-body';
import { readRoutedFailure } from './read-routed-failure';
import { readSetRoute } from './read-set-route';
import { requireTicketHost } from './require-ticket-host';
import { serveSet } from './serve-set';
import { toPeerError } from './to-peer-error';
import { toTicketImp } from './to-ticket-imp';
import type { SetRoute, StepContext, Verified } from './types';

export interface MovePeerHandler {
  readonly respond: (request: Request, peer: string | null) => Promise<Response>;
}

interface MovePeerHandlerDeps {
  readonly calls: MovePeerCalls;

  // the signed reads of a set that this host sent
  readonly sets: Readonly<{
    // the sender's ticket that this secret opens, or null when none does
    readonly readSetReader: (ticket: OpaqueToken) => Promise<SetReader | null>;

    // writes that the receiver read the blob of a ticket to its end
    readonly recordRead: (ticketId: string, digest: string) => Promise<void>;
    readonly reads: SetReads;
  }>;

  // the receiver's calls on the ticket that this host holds as the sender
  readonly sends: Pick<
    SendCalls,
    'requireTicket' | 'writeFetched' | 'accept' | 'abort' | 'ask' | 'done'
  >;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly signer: PeerSigner;
  readonly now: () => number;
}

type Step = 'offer' | 'receive' | 'commit' | 'abort';

type SendStep = Extract<SendCall, 'accept' | 'abort' | 'ask' | 'done'>;

export function createMovePeerHandler(deps: MovePeerHandlerDeps): MovePeerHandler {
  const record = (
    audited: Readonly<{
      step: string;
      auth: Verified;
      imp: AuditedImp | null;
      startedAt: number;
    }>,
    failure: unknown,
  ) => {
    deps.audit.record(
      {
        procedure: `move.${audited.step}`,
        actor: { kind: 'host', display: audited.auth.name },
        imp: audited.imp,
        startedAt: audited.startedAt,
      },
      failure,
    );
  };

  // Runs the step for a ticket, checking in this order: the ticket's secret matches, the ticket was
  // made for this caller, the request's nonce is new, its body matches its digest, and the move's
  // own state allows the call. A request that fails an earlier check writes no nonce.
  const withTicket = async <T>(
    auth: Verified,
    step: Readonly<{
      name: Step;
      peerStep: PeerStep;

      // the failure an answer holds, for a step whose refusals come back as responses
      readFailure?: (result: T) => Promise<unknown>;
    }>,
    call: (context: StepContext) => T | PromiseLike<T>,
  ): Promise<T> => {
    const startedAt = deps.now();
    const found: { checked: CheckedTicket | null } = { checked: null };

    try {
      found.checked = await deps.calls.requireTicket(auth.request);

      requireTicketHost(found.checked, auth.caller);

      await requireNewNonce(auth.claim);

      const body = await readBoundedBody(auth.request);

      await requireAllowed(found.checked, step.peerStep, auth.caller, auth.name);

      const result = await call({
        verified: auth,
        checked: found.checked,
        body,
        isBodyValid: isBodyMatching(auth.request, body),
      });

      const failure = await step.readFailure?.(result);

      record(
        { step: step.name, auth, imp: toTicketImp(found.checked), startedAt },
        failure ?? null,
      );

      return result;
    } catch (error) {
      record({ step: step.name, auth, imp: toTicketImp(found.checked), startedAt }, error);
      throw error;
    }
  };

  const requireNewNonce = async (claim: PeerClaim): Promise<void> => {
    const nonce = await deps.calls.claimNonce(claim.issuer, claim.nonce, claim.createdAtMs);

    if (nonce !== 'written') {
      const code = match(nonce)
        .with('replayed', () => 'CONFLICT' as const)
        .with('full', () => 'TOO_MANY_REQUESTS' as const)
        .with('stale', 'ahead', () => 'UNAUTHORIZED' as const)
        .exhaustive();

      throw new MoveRequestError(code, describeNonceRefusal(nonce));
    }
  };

  const requireAllowed = async (
    checked: CheckedTicket,
    peerStep: PeerStep,
    caller: PeerCaller,
    name: string,
  ): Promise<void> => {
    const deadline = await deps.calls.readDeadline(checked, peerStep);

    requireMoveAllowed(peerStep, { ...deadline, isAllowedNow: true }, checked.row.peer_issuer, {
      caller,
      name,
    });
  };

  const requireMoveAllowed = (
    peerStep: PeerStep,
    deadline: Readonly<{ expiresAt: number; survivesExpiry: boolean; isAllowedNow: boolean }>,
    ticketIssuer: string | null,
    who: Readonly<{ caller: PeerCaller; name: string }>,
  ): void => {
    if (deps.now() >= deadline.expiresAt && !deadline.survivesExpiry) {
      throw new MoveRequestError('GONE', describeExpiry(peerStep));
    }

    const decision = decide({
      principal: buildHostPrincipal(who.caller.issuer, who.name),
      scope: 'manage',
      now: deps.now(),
      target: {
        on: 'move',
        peer: { iss: who.caller.issuer, sub: 'host' },
        ticketPeer: { iss: ticketIssuer ?? '', sub: 'host' },
        expiresAt: deadline.expiresAt,
        isAllowedNow: deadline.isAllowedNow,
        survivesExpiry: deadline.survivesExpiry,
      },
    });

    if (!decision.allowed) {
      throw new MoveRequestError('FORBIDDEN', decision.message);
    }
  };

  const base = implement(movePeerContract).$context<StepContext>();

  const peer = base.use(async (options) => {
    try {
      return await options.next();
    } catch (error) {
      throw toORPCError(error);
    }
  });

  // the middleware is on each procedure already, and a router of `peer` would add it again
  const router = base.router({
    offer: peer.offer.handler((options) =>
      deps.calls.offer(options.context.verified.caller, options.input),
    ),
    commit: peer.commit.handler((options) =>
      deps.calls.commit(options.context.verified.caller, options.context.checked),
    ),
    abort: peer.abort.handler((options) =>
      deps.calls.abort(options.context.verified.caller, options.context.checked),
    ),
  });

  const handler = new OpenAPIHandler(router, {
    errorStatusMap: { ...ERROR_STATUS_MAP },
    errorResponseBodyEncoder: encodePeerError,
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

  const respondRouted = (step: 'offer' | 'commit' | 'abort', auth: Verified): Promise<Response> => {
    const routed = async (context: StepContext): Promise<Response> => {
      if (!context.isBodyValid) {
        throw new MoveRequestError('BAD_REQUEST', 'the body does not match its Content-Digest');
      }

      // oRPC reads the body once, so it gets a request that holds the bytes that were checked
      const handled = await handler.handle(
        new Request(auth.request.url, {
          method: auth.request.method,
          headers: auth.request.headers,
          ...(context.body !== null && context.body.length > 0 && { body: context.body }),
        }),
        { context },
      );

      if (!handled.matched) {
        throw new MoveRequestError('NOT_FOUND', 'no such move step');
      }

      return handled.response;
    };

    // the router answers a refusal as a response, so the audit reads the failure from it
    return withTicket(
      auth,
      {
        name: step,
        peerStep: step,
        readFailure: (response) => readRoutedFailure(response.clone()),
      },
      routed,
    );
  };

  // Answers a call of the receiver on the ticket that this host holds as the sender, with the
  // checks of the receiver's steps in the same order. The ticket's phase and outcome decide which
  // calls pass.
  const respondSend = async (call: SendStep, auth: Verified): Promise<Response> => {
    const startedAt = deps.now();
    const found: { checked: CheckedSendTicket | null } = { checked: null };

    const audited = (failure: unknown): void => {
      const row = found.checked?.row;

      record(
        {
          step: `send.${call}`,
          auth,
          imp:
            row === undefined
              ? null
              : { id: row.imp_id, project: row.imp_project, name: row.imp_name },
          startedAt,
        },
        failure,
      );
    };

    try {
      const checked = await deps.sends.requireTicket(auth.request);

      found.checked = checked;

      if (checked.row.peer_issuer !== auth.caller.issuer) {
        throw new MoveRequestError('FORBIDDEN', 'this move ticket was not made for this host');
      }

      await requireNewNonce(auth.claim);

      const body = await readBoundedBody(auth.request);

      if (body !== null && body.length > 0) {
        throw new MoveRequestError('BAD_REQUEST', `a ${call} has no body`);
      }

      // the accept settles the fetch, so an expired ticket is refused before that write
      if (call === 'accept' && deps.now() >= checked.row.expires_at) {
        throw new MoveRequestError('GONE', describeExpiry(call));
      }

      const current = call === 'accept' ? await deps.sends.writeFetched(checked) : checked;

      requireMoveAllowed(
        call,
        {
          expiresAt: current.row.expires_at,
          survivesExpiry: call === 'ask' || call === 'done',
          isAllowedNow: isSendCallAllowed(current.row.phase, current.row.outcome, call),
        },
        current.row.peer_issuer,
        auth,
      );

      const answer = await deps.sends[call](current);

      audited(null);

      return Response.json(answer);
    } catch (error) {
      audited(error);
      throw error;
    }
  };

  const respondReceive = async (auth: Verified): Promise<Response> => {
    const headers = auth.request.headers;
    const isFinish = headers.get(MOVE_FINISH_HEADER) === '1';
    const part = Number(headers.get(MOVE_PART_HEADER) ?? '0');

    if (!Number.isSafeInteger(part) || part < 0) {
      throw new MoveRequestError('BAD_REQUEST', `bad part number ${headers.get(MOVE_PART_HEADER)}`);
    }

    const peerStep: PeerStep = match({ isFinish, part })
      .with({ isFinish: true }, () => 'finish' as const)
      .with({ part: 0 }, () => 'first-part' as const)
      .otherwise(() => 'part' as const);

    const received = await withTicket(auth, { name: 'receive', peerStep }, (context) => {
      const partRequest: PartRequest = {
        part,
        isFinish,
        body: context.body,
        isBodyValid: context.isBodyValid,
      };

      return deps.calls.receive(auth.caller, context.checked, partRequest);
    });

    return match(received)
      .with({ kind: 'part' }, (sent) => Response.json({ part: sent.part }, { status: 202 }))
      .with({ kind: 'receipt' }, (sent) => Response.json(sent.receipt))
      .exhaustive();
  };

  const answer = (auth: Verified): Promise<Response> => {
    const step = new URL(auth.request.url).pathname.slice('/move/'.length);

    return match(step)
      .with('receive', () => respondReceive(auth))
      .with('offer', 'commit', 'abort', (routed) => respondRouted(routed, auth))
      .with('send/accept', () => respondSend('accept', auth))
      .with('send/abort', () => respondSend('abort', auth))
      .with('send/ask', () => respondSend('ask', auth))
      .with('send/done', () => respondSend('done', auth))
      .otherwise(() => {
        throw new MoveRequestError('NOT_FOUND', 'no such move step');
      });
  };

  const signAnswer = (auth: Verified, response: Response): Promise<Response> =>
    signPeerAnswer(
      deps.signer,
      {
        method: auth.request.method,
        targetUri: auth.targetUri,
        headers: auth.request.headers,
      },
      response,
    );

  const requireSigner = async (
    request: Request,
  ): Promise<{
    claim: PeerClaim;
    keyX: string;
    name: string;
    targetUri: string;
  }> => {
    const parsed = parsePeerClaim(request.headers);

    if (parsed.kind === 'refused') {
      throw new MoveRequestError('UNAUTHORIZED', parsed.message);
    }

    const claim = parsed.claim;

    // never the URL the server saw, which a proxy in front of it can rewrite
    const requested = new URL(request.url);

    const peerUrl = await deps.calls.readPeerUrl();

    // the href keeps an empty query, a bare "?", which the search of a URL drops
    const targetUri = new URL(requested.href.slice(requested.origin.length), peerUrl).toString();

    const issuer = await deps.signer.readIssuer(claim.issuer);

    const key =
      issuer === null
        ? null
        : findSigningKey(
            {
              message: {
                method: request.method,
                targetUri,
                headers: request.headers,
              },
              request: null,
              input: claim.input,
              signature: claim.signature,
            },
            issuer.keys,
          );

    if (key === null) {
      throw new MoveRequestError('UNAUTHORIZED', 'no trusted key signed this request');
    }

    return {
      claim,
      keyX: key.x,
      name: issuer?.name ?? claim.issuer,
      targetUri,
    };
  };

  // Refuses, with an unsigned answer, a request from outside the tailnet or one that no trusted
  // key signed. Every later refusal is signed, for it answers a request that is known to be a
  // host's own.
  const authenticate = async (
    request: Request,
    peerAddress: string | null,
  ): Promise<Verified | Response> => {
    try {
      if (peerAddress === null || !deps.calls.ranges.isAllowed(peerAddress)) {
        throw new MoveRequestError('FORBIDDEN', 'moves come only over the tailnet');
      }

      const signer = await requireSigner(request);

      return {
        request,
        caller: { issuer: signer.claim.issuer, keyX: signer.keyX },
        claim: signer.claim,
        targetUri: signer.targetUri,
        name: signer.name,
      };
    } catch (error) {
      const failure = toPeerError(error);

      return Response.json(encodePeerError(failure), {
        status: ERROR_STATUS_MAP[failure.code] ?? 500,
      });
    }
  };

  // Answers a read of the set that this host sent. The checks run in the order of the POST steps:
  // the ticket, the host it was made for, the nonce, the body, then `decide`. The blob's answer is
  // signed before its body, from the digest that the route names, and the body streams unread.
  const respondSet = async (route: SetRoute, auth: Verified): Promise<Response> => {
    const startedAt = deps.now();

    const audited = (failure: unknown): void => {
      record({ step: 'fetch', auth, imp: null, startedAt }, failure);
    };

    try {
      const ticket = readTicketHeader(auth.request);

      if (ticket === null) {
        throw new MoveRequestError('UNAUTHORIZED', 'no move ticket in the Imp-Move-Ticket header');
      }

      const reader = await deps.sets.readSetReader(ticket);

      if (reader === null) {
        throw new MoveRequestError('UNAUTHORIZED', 'unknown move ticket');
      }

      if (reader.issuer !== auth.caller.issuer) {
        throw new MoveRequestError('FORBIDDEN', 'this move ticket was not made for this host');
      }

      if (reader.setName !== `move/${ticket.id}`) {
        throw new MoveRequestError('FORBIDDEN', 'this move ticket does not name its own set');
      }

      await requireNewNonce(auth.claim);

      const body = await readBoundedBody(auth.request);

      if (body !== null && body.length > 0) {
        throw new MoveRequestError('BAD_REQUEST', 'a read of a set has no body');
      }

      requireMoveAllowed(
        'fetch',
        {
          expiresAt: reader.expiresAtMs,
          survivesExpiry: false,
          isAllowedNow: isSendCallAllowed(reader.phase, reader.outcome, 'fetch'),
        },
        reader.issuer,
        auth,
      );

      const answered = await serveSet(deps, route, reader, auth);

      audited(null);

      return answered;
    } catch (error) {
      audited(error);
      throw error;
    }
  };

  return {
    respond: async (request, peerAddress) => {
      const route = readSetRoute(request);

      if (route === null && request.method !== 'POST') {
        return Response.json({ error: 'not found' }, { status: 404 });
      }

      const authenticated = await authenticate(request, peerAddress);

      if (authenticated instanceof Response) {
        return authenticated;
      }

      try {
        const answered =
          route === null ? await answer(authenticated) : await respondSet(route, authenticated);

        return route === null ? await signAnswer(authenticated, answered) : answered;
      } catch (error) {
        const failure = toPeerError(error);

        return signAnswer(
          authenticated,
          Response.json(encodePeerError(failure), {
            status: ERROR_STATUS_MAP[failure.code] ?? 500,
          }),
        );
      }
    },
  };
}
