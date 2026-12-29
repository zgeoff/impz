import { readWithoutIdleLimit } from '@impz/client';
import { getErrorMessage } from '@impz/shared';
import type { Logger } from '@logtape/logtape';
import type { Server } from 'bun';
import { openUpstreamSocket } from '../../platform/http/open-upstream-socket';
import type { UpstreamSocket } from '../../platform/http/types';
import type { StartTimer } from '../../platform/process/start-timer';
import { tapStream } from '../../platform/process/tap-stream';
import { buildErrorPage } from './build-error-page';
import { HOP_HEADERS, buildUpstreamHeaders } from './build-upstream-headers';
import { PEER_HEADER, isCallerPath } from './forwarded-peers';
import type { ForwardedPeers } from './forwarded-peers';
import type { SocketData } from './types';

const UPSTREAM_SOCKET_TIMEOUT_MS = 10_000;

interface ForwarderDeps {
  readonly peers: ForwardedPeers;
  readonly logger: Pick<Logger, 'warning'>;
  readonly startTimer: StartTimer;
  readonly upstreamSocketTimeoutMs?: number;
}

type ProxyServer = Server<SocketData>;

interface HandleWebSocketOptions {
  readonly request: Request;
  readonly server: ProxyServer;
  readonly target: string;
  readonly headers: Readonly<Headers>;
  readonly release: () => void;
  readonly signal: AbortSignal;
  readonly until?: AbortSignal;
}

interface UpstreamOptions {
  readonly release: () => void;
  readonly signal?: AbortSignal;
  readonly until?: AbortSignal;
  readonly wokeMs: number | null;
  readonly formatFailure: (reason: string) => string;

  readonly toApi: boolean;
  readonly public: { readonly dropAuthorization: boolean } | null;
  readonly forwardsHost: boolean;

  readonly imp: string | null;
}

export function createProxyForwarder(deps: Readonly<ForwarderDeps>) {
  const upstreamSocketTimeoutMs = deps.upstreamSocketTimeoutMs ?? UPSTREAM_SOCKET_TIMEOUT_MS;

  const sendUpstream = async (
    request: Request,
    server: ProxyServer,
    address: string,
    options: UpstreamOptions,
  ): Promise<Response | undefined> => {
    const wokeMs = options.wokeMs;
    const release = options.release;
    const signal = options.signal ?? request.signal;

    const url = new URL(request.url);

    const target = `${address}${url.pathname}${url.search}`;
    const client = server.requestIP(request)?.address;

    const upstreamHeaders = buildUpstreamHeaders(request, {
      toApi: options.toApi,
      forwardsHost: options.forwardsHost,
      client,
      protocol: url.protocol.slice(0, -1),
    });

    if (options.public?.dropAuthorization === true) {
      upstreamHeaders.delete('authorization');
    }

    // a public client's forwarding headers are whatever it chose to send, so
    // X-Forwarded-For comes from the socket alone
    if (options.public !== null) {
      upstreamHeaders.delete('forwarded');
      upstreamHeaders.delete('x-real-ip');
      upstreamHeaders.delete('x-forwarded-for');

      if (client !== undefined) {
        upstreamHeaders.set('x-forwarded-for', client);
      }
    }

    upstreamHeaders.delete(PEER_HEADER);

    if (options.toApi && client !== undefined && isCallerPath(url.pathname)) {
      upstreamHeaders.set(PEER_HEADER, deps.peers.register(client));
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
      });
    }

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
                  deps.logger.warning('the upstream closed {method} {path} mid-stream: {reason}', {
                    ...(options.imp !== null && { imp: options.imp }),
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

      return buildErrorPage(502, options.formatFailure(getErrorMessage(error)));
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
      upstream = await openUpstreamSocket(target, protocols, options.headers, {
        timeoutMs: upstreamSocketTimeoutMs,
        startTimer: deps.startTimer,
        signal,
      });
    } catch (error) {
      options.release();

      const reason = getErrorMessage(error);

      return buildErrorPage(502, `The WebSocket to ${target} failed: ${reason}`);
    }

    const handleEarlyMessage = (event: MessageEvent<string | ArrayBuffer>): void => {
      pending.push(event.data);
    };

    upstream.addEventListener('message', handleEarlyMessage);

    const cut = () => upstream.terminate();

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
        return;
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
