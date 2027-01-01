import type { Server } from 'bun';
import type { openUpstreamSocket } from '../../../platform/http/open-upstream-socket';
import type { UpstreamSocket } from '../../../platform/http/types';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { buildGuestGoneAnswer } from './build-guest-gone-answer';
import { planUpgrade } from './plan-upgrade';
import type { UpgradeDeps, UpgradePlan } from './plan-upgrade';
import type { RelayData } from './relay-socket-handler';
import type { LiveConnections } from './terminators';

export interface RelayDeps extends UpgradeDeps {
  readonly connections: LiveConnections;
  readonly openUpstreamSocket: typeof openUpstreamSocket;
  readonly maxQueueBytes?: number;
}

const OPEN_TIMEOUT_MS = 10_000;

// RFC 6455's policy violation: the grant that let the connection open is gone
const GRANT_GONE_CODE = 1008;

export async function relayWebSocket(
  deps: RelayDeps,
  request: Request,
  server: Server<RelayData>,
): Promise<Response | undefined> {
  const guest: RelayData['guest'] = { socket: null };

  const state: { upstream: UpstreamSocket | null; isGrantGone: boolean } = {
    upstream: null,
    isGrantGone: false,
  };

  // tracked before the grant is read, so a revoke that lands while the
  // grant is read or the service answers still ends the connection
  const untrack = deps.connections.track(() => {
    state.isGrantGone = true;
    guest.socket?.close(GRANT_GONE_CODE, 'the grant is gone');
    state.upstream?.close();
  });

  let plan: UpgradePlan;

  try {
    plan = await planUpgrade(deps, request);
  } catch (error) {
    untrack();
    throw error;
  }

  if (plan.kind === 'refused') {
    untrack();

    return plan.response;
  }

  if (state.isGrantGone) {
    untrack();

    plan.audit.recordAnswer(403);

    return refuseGoneGrant(deps.host);
  }

  if (request.signal.aborted) {
    untrack();

    return buildGuestGoneAnswer();
  }

  let upstream: UpstreamSocket;

  try {
    upstream = await deps.openUpstreamSocket(plan.url, plan.protocols, plan.headers, {
      timeoutMs: OPEN_TIMEOUT_MS,
      startTimer: startRealTimer,
      ...(plan.ca !== null && { ca: plan.ca }),
    });
  } catch {
    untrack();

    plan.audit.recordAnswer(502);

    return new Response(`could not open a websocket to ${deps.host}\n`, { status: 502 });
  }

  state.upstream = upstream;

  plan.audit.recordOpen();

  if (state.isGrantGone) {
    untrack();

    upstream.close();
    plan.audit.recordClose();

    return refuseGoneGrant(deps.host);
  }

  const pending: (string | ArrayBuffer)[] = [];

  const handleEarlyMessage = (event: MessageEvent<string | ArrayBuffer>): void => {
    pending.push(event.data);
  };

  upstream.addEventListener('message', handleEarlyMessage);

  const upgraded = server.upgrade(request, {
    data: {
      upstream,
      pending,
      handleEarlyMessage,
      audit: plan.audit,
      untrack,
      guest,
      maxQueueBytes: deps.maxQueueBytes,
    },
    ...(upstream.protocol !== '' && { headers: { 'sec-websocket-protocol': upstream.protocol } }),
  });

  if (!upgraded) {
    untrack();

    upstream.close();
    plan.audit.recordClose();

    return new Response('websocket upgrade failed\n', { status: 400 });
  }

  return undefined;
}

function refuseGoneGrant(host: string): Response {
  return new Response(`no credential is granted for ${host}\n`, { status: 403 });
}
