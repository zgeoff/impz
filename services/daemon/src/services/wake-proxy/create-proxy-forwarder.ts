import { readWithoutIdleLimit } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import type { UpstreamSocket } from '@impz/shared/sockets/types';
import { tapStream } from '@impz/shared/streams/tap-stream';
import type { Log } from '../../core/tables/types';
import { buildRoutePage } from './build-route-page';
import { HOP_HEADERS, buildUpstreamHeaders } from './build-upstream-headers';
import type {
  ForwardOptions,
  OpenUpstreamSocket,
  ProxyServer,
  StartTimer,
  StripSessionCookie,
} from './types';

const UPSTREAM_SOCKET_TIMEOUT_MS = 10_000;

interface ForwarderDeps {
  readonly peerHeader: string;
  readonly registerPeer: (path: string, address: string) => string | undefined;
  readonly log: Pick<Log, 'warn'>;
  readonly startTimer: StartTimer;
  readonly stripSessionCookie: StripSessionCookie;
  readonly openUpstreamSocket: OpenUpstreamSocket;
  readonly upstreamSocketTimeoutMs?: number;
}

interface HandleWebSocketOptions {
  readonly request: Request;
  readonly server: ProxyServer;
  readonly target: string;
  readonly headers: Readonly<Headers>;
  readonly release: () => void;
  readonly signal: AbortSignal;
  readonly until?: AbortSignal;
  readonly buildFailedPage: (reason: string) => Response;
}

export function createProxyForwarder(deps: Readonly<ForwarderDeps>) {
  const upstreamSocketTimeoutMs = deps.upstreamSocketTimeoutMs ?? UPSTREAM_SOCKET_TIMEOUT_MS;

  const sendUpstream = async (
    request: Request,
    server: ProxyServer,
    address: string,
    options: ForwardOptions,
  ): Promise<Response | undefined> => {
    const wokeMs = options.wokeMs;
    const release = options.release;
    const signal = options.signal;
    const route = options.route;

    const url = new URL(request.url);

    const target = `${address}${url.pathname}${url.search}`;
    const client = server.requestIP(request)?.address;

    const upstreamHeaders = buildUpstreamHeaders(request, {
      stripSessionCookie: route === null ? null : deps.stripSessionCookie,
      forwardsHost: route?.keepsForwardedHost === true,
      client,
      protocol: url.protocol.slice(0, -1),
    });

    if (route?.dropsAuthorization === true) {
      upstreamHeaders.delete('authorization');
    }

    // a public client's forwarding headers are whatever it chose to send, so
    // X-Forwarded-For comes from the socket alone
    if (route?.visitor === 'public') {
      upstreamHeaders.delete('forwarded');
      upstreamHeaders.delete('x-real-ip');
      upstreamHeaders.delete('x-forwarded-for');

      if (client !== undefined) {
        upstreamHeaders.set('x-forwarded-for', client);
      }
    }

    upstreamHeaders.delete(deps.peerHeader);

    if (route === null && client !== undefined) {
      const handle = deps.registerPeer(url.pathname, client);

      if (handle !== undefined) {
        upstreamHeaders.set(deps.peerHeader, handle);
      }
    }

    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      return handleWebSocket({
        request,
        server,
        target: `ws://${target}`,
        headers: upstreamHeaders,
        release,
        signal,
        ...(options.until !== undefined && { until: options.until }),
        buildFailedPage: (reason) =>
          buildFailedPage(route, `The WebSocket to ws://${target} failed: ${reason}`),
      });
    }

    // fetch closes its socket on an abort, but the body tells of it only on a read, and a client that
    // has stopped reading asks for none
    signal.addEventListener('abort', release, { once: true });

    try {
      const upstream = await readWithoutIdleLimit(`http://${target}`, {
        method: request.method,
        headers: upstreamHeaders,
        body: request.body,
        redirect: 'manual',
        decompress: false,
        keepalive: false,

        // no limit on a silent answer here: an imp's long poll or a long API
        // call ends when its client's own deadline does, since a client that
        // goes away stops the upstream request too
        signal,
      });

      const headers = new Headers(upstream.headers);

      for (const header of HOP_HEADERS) {
        headers.delete(header);
      }

      if (wokeMs !== null) {
        headers.set('x-imp-wake-ms', String(wokeMs));
      }

      const body =
        upstream.body === null
          ? null
          : tapStream(upstream.body, {
              onEnd: (end) => {
                release();

                if (end.kind === 'error') {
                  deps.log.warn('the upstream closed {method} {path} mid-stream: {reason}', {
                    ...(route !== null && { imp: route.label }),
                    method: request.method,
                    path: url.pathname,
                    reason: getErrorMessage(end.error),
                  });
                }
              },
            });

      if (body === null) {
        release();
      }

      return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: [...headers],
      });
    } catch (error) {
      release();

      return buildFailedPage(route, options.formatFailure(getErrorMessage(error)));
    }
  };

  const handleWebSocket = async (
    options: HandleWebSocketOptions,
  ): Promise<Response | undefined> => {
    const request = options.request;
    const target = options.target;
    const signal = options.signal;

    const protocols = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((protocol) => protocol.trim())
      .filter((protocol) => protocol !== '');

    let upstream: UpstreamSocket;
    const pending: (string | ArrayBuffer)[] = [];

    try {
      upstream = await deps.openUpstreamSocket(target, protocols, options.headers, {
        timeoutMs: upstreamSocketTimeoutMs,
        startTimer: deps.startTimer,
        signal,
      });
    } catch (error) {
      options.release();

      return options.buildFailedPage(getErrorMessage(error));
    }

    const handleEarlyMessage = (event: MessageEvent<string | ArrayBuffer>): void => {
      pending.push(event.data);
    };

    upstream.addEventListener('message', handleEarlyMessage);

    const cut = () => {
      upstream.terminate();
    };

    const release = () => {
      options.until?.removeEventListener('abort', cut);
      options.release();
    };

    try {
      options.until?.addEventListener('abort', cut, { once: true });

      if (
        !signal.aborted &&
        options.server.upgrade(request, {
          data: { upstream, pending, handleEarlyMessage, release },
          ...(upstream.protocol !== '' && {
            headers: { 'sec-websocket-protocol': upstream.protocol },
          }),
        })
      ) {
        return undefined;
      }
    } catch (error) {
      upstream.close();

      release();
      throw error;
    }

    upstream.close();

    release();

    return new Response('websocket upgrade failed', { status: 400 });
  };

  return sendUpstream;
}

function buildFailedPage(route: ForwardOptions['route'], detail: string): Response {
  return buildRoutePage(route ?? { visitor: 'tailnet' }, 502, detail);
}
