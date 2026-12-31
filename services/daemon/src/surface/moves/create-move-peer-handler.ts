import { ERROR_STATUS_MAP } from '@impz/api';
import { match } from 'ts-pattern';
import { isRefused } from '../../core/tables/refused';
import {
  MOVE_TICKET_HEADER,
  readTicketHeader,
} from '../../features/moves/peers/build-ticket-header';
import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import { signPeerAnswer } from '../../features/moves/peers/sign-peer-answer';
import type { SetReads } from '../../features/moves/sets/create-set-reads';
import { findSigningKey } from '../../features/moves/trust/find-signing-key';
import { isContentDigestMatching } from '../../features/moves/trust/is-content-digest-matching';
import type { PeerRead } from '../../features/moves/trust/types';
import type { SendCalls } from '../../imp-ops/moves/create-send-tickets';
import type { MovePeerCalls } from '../../imp-ops/moves/move-receiver';
import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import type { CheckedSendTicket, PeerCaller, SendCall, SetReader } from '../../imp-ops/moves/types';
import { buildHostPrincipal } from '../../platform/caller/build-host-principal';
import { ImpdError } from '../../platform/errors/impd-error';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import type { ApiAudit, AuditedImp } from '../../services/access/audit/api-audit';
import { checkAccess } from '../../services/access/check-access';
import { createOpenResponder } from './create-open-responder';
import { describeNonceRefusal } from './describe-nonce-refusal';
import { encodePeerError } from './encode-peer-error';
import { isSendCallAllowed } from './is-send-call-allowed';
import { parsePeerClaim } from './parse-peer-claim';
import type { PeerClaim } from './parse-peer-claim';
import { readBoundedBody } from './read-bounded-body';
import { readSetRoute } from './read-set-route';
import { serveSet } from './serve-set';
import { toPeerError } from './to-peer-error';
import type { SetRoute, Verified } from './types';

export interface MovePeerHandler {
  readonly respond: (request: Request, peer: string | null) => Promise<Response>;
}

interface SignedCall extends Pick<PeerClaim, 'issuer' | 'nonce' | 'createdAtMs'> {
  // the public half of the key that signed the call
  readonly keyX: string;
}

interface MovePeerHandlerDeps {
  // null in a build with no moves feature
  readonly tickets: Readonly<{
    // the answer to a call about a ticket, or null for a call that this host doesn't have
    readonly respond: (step: string, call: SignedCall, body: unknown) => Promise<object | null>;
  }> | null;
  readonly calls: MovePeerCalls;

  // the signed reads of a set that this host sent
  readonly sets: Readonly<{
    // the sender's ticket that this secret opens, or null when none does
    readonly readSetReader: (ticket: OpaqueToken) => Promise<SetReader | null>;

    // writes that the receiver read the blob of a ticket to its end
    readonly recordRead: SendCalls['recordRead'];
    readonly reads: SetReads;
  }>;

  // the receiver's calls on the ticket that this host holds as the sender
  readonly sends: Pick<
    SendCalls,
    'requireTicket' | 'readFetched' | 'accept' | 'abort' | 'ask' | 'done'
  >;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly signer: PeerSigner;
  readonly readTrustEnd: (issuer: string) => PeerRead;
  readonly now: () => number;
}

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

  const requireMoveAllowed = (
    deadline: Readonly<{ expiresAt: number; survivesExpiry: boolean; isAllowedNow: boolean }>,
    ticketIssuer: string | null,
    who: Readonly<{ caller: PeerCaller; name: string }>,
  ): void => {
    if (deps.now() >= deadline.expiresAt && !deadline.survivesExpiry) {
      throw new MoveRequestError('GONE', 'the move ticket has expired');
    }

    const decision = checkAccess({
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

  const recordCall = (step: string, auth: Verified, startedAt: number, failure: unknown) => {
    record({ step, auth, imp: null, startedAt }, failure);
  };

  const respondOpen = createOpenResponder({
    calls: deps.calls,
    now: deps.now,
    record: recordCall,
  });

  const readTicketAnswer = async (step: string, auth: Verified) => {
    const body = await readBoundedBody(auth.request);

    const digest = auth.request.headers.get('content-digest');

    if (body === null || !isContentDigestMatching(digest, body)) {
      throw new MoveRequestError('BAD_REQUEST', 'the body does not match its Content-Digest');
    }

    const answer = await deps.tickets?.respond(
      step,
      {
        issuer: auth.caller.issuer,
        keyX: auth.caller.keyX,
        nonce: auth.claim.nonce,
        createdAtMs: auth.claim.createdAtMs,
      },
      parseJson(body),
    );

    if (answer === undefined || answer === null) {
      throw new MoveRequestError('NOT_FOUND', 'no such move step');
    }

    return answer;
  };

  // Answers a call about a ticket. A refusal goes out whole, because the other host acts on its
  // code.
  const respondTicketCall = async (step: string, auth: Verified): Promise<Response> => {
    const startedAt = deps.now();

    try {
      const answer = await readTicketAnswer(step, auth);

      if (!isRefused(answer)) {
        recordCall(step, auth, startedAt, null);

        return Response.json(answer);
      }

      recordCall(step, auth, startedAt, new ImpdError(answer.code, { message: answer.message }));

      return Response.json(answer, { status: ERROR_STATUS_MAP[answer.code] ?? 409 });
    } catch (error) {
      recordCall(step, auth, startedAt, error);
      throw error;
    }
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

      // every check runs before the call's first write, and each write that the expiry bounds
      // checks it again in its own statement, so no refusal follows a write
      const current = call === 'accept' ? await deps.sends.readFetched(checked) : checked;

      requireMoveAllowed(
        {
          expiresAt: checked.row.expires_at,
          survivesExpiry: call === 'ask' || call === 'done',

          // An unreadable set needs an abort in the sender's transaction rather than a phase refusal.
          isAllowedNow:
            current === null || isSendCallAllowed(current.row.phase, current.row.outcome, call),
        },
        checked.row.peer_issuer,
        auth,
      );

      const answer = await deps.sends[call](checked);

      audited(null);

      return Response.json(answer);
    } catch (error) {
      audited(error);
      throw error;
    }
  };

  const answer = (auth: Verified): Promise<Response> => {
    const step = new URL(auth.request.url).pathname.slice('/move/'.length);

    // a ticket of the old kind holds a secret behind a dot, and its open brings it with the answer
    const ticket = auth.request.headers.get(MOVE_TICKET_HEADER);

    if (step === 'open' && ticket?.includes('.') === false) {
      return respondTicketCall(step, auth);
    }

    return match(step)
      .with('open', () => respondOpen(auth))
      .with('check', 'accept', 'done', 'drop', (call) => respondTicketCall(call, auth))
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
    claim: PeerClaim,
  ): Promise<{
    keyX: string;
    name: string;
    targetUri: string;
  }> => {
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
    isSetRead: boolean,
  ): Promise<Verified | Response> => {
    let trustEnd: PeerRead | undefined;

    try {
      if (peerAddress === null || !deps.calls.ranges.isAllowed(peerAddress)) {
        throw new MoveRequestError('FORBIDDEN', 'moves come only over the tailnet');
      }

      const parsed = parsePeerClaim(request.headers);

      if (parsed.kind === 'refused') {
        throw new MoveRequestError('UNAUTHORIZED', parsed.message);
      }

      const claim = parsed.claim;

      if (isSetRead) {
        trustEnd = deps.readTrustEnd(claim.issuer);
      }

      const signer = await requireSigner(request, claim);

      return {
        request,
        caller: { issuer: claim.issuer, keyX: signer.keyX },
        claim,
        trustEnd,
        targetUri: signer.targetUri,
        name: signer.name,
      };
    } catch (error) {
      trustEnd?.end();
      const failure = toPeerError(error);

      return Response.json(encodePeerError(failure), {
        status: ERROR_STATUS_MAP[failure.code] ?? 500,
      });
    }
  };

  // Answers a read of the set that this host sent. The checks run in the order of the POST steps:
  // the ticket, the host it was made for, the nonce, the body, then `checkAccess`. The blob's answer is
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

      const authenticated = await authenticate(request, peerAddress, route !== null);

      if (authenticated instanceof Response) {
        return authenticated;
      }

      try {
        const answered =
          route === null ? await answer(authenticated) : await respondSet(route, authenticated);

        return route === null ? await signAnswer(authenticated, answered) : answered;
      } catch (error) {
        authenticated.trustEnd?.end();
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

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new MoveRequestError('BAD_REQUEST', 'the body is not JSON');
  }
}
