import type { Server } from 'bun';
import { stripSessionCookie } from '../../platform/http/session-cookie';

// hop-by-hop headers (RFC 9110 7.6.1) stay on their own hop
export const HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

interface UpstreamHeaderOptions {
  readonly toApi: boolean;
  readonly forwardsHost: boolean;
}

export function buildUpstreamHeaders(
  request: Request,
  server: Pick<Server<never>, 'requestIP'>,
  options: Readonly<UpstreamHeaderOptions>,
): Headers {
  const keepSession = options.toApi;

  const headers = new Headers(request.headers);

  for (const header of HOP_HEADERS) {
    headers.delete(header);
  }

  const socketHeaders = [...headers.keys()].filter((header) => header.startsWith('sec-websocket-'));

  for (const header of socketHeaders) {
    headers.delete(header);
  }

  // a browser sends the dashboard's session cookie to every port of this
  // host, imps' ports too, and an imp must not get it
  const cookie = headers.get('cookie');
  const kept = cookie === null || keepSession ? cookie : stripSessionCookie(cookie);

  if (kept === null) {
    headers.delete('cookie');
  } else {
    headers.set('cookie', kept);
  }

  // one request per upstream connection: an idle keep-alive socket would
  // show as an established TCP connection in the guest and keep it awake
  headers.set('connection', 'close');

  const client = server.requestIP(request)?.address;

  if (client !== undefined) {
    const forwarded = request.headers.get('x-forwarded-for');
    const chain = forwarded === null ? client : `${forwarded}, ${client}`;

    headers.set('x-forwarded-for', chain);
  }

  // Tailscale sends Host: localhost to a Unix target and keeps the client's Host in
  // X-Forwarded-Host. The imp sees that Host; no check reads it to pick or allow an imp.
  const forwardedHost = request.headers.get('x-forwarded-host');

  if (options.forwardsHost && forwardedHost !== null && forwardedHost !== '') {
    headers.set('host', forwardedHost);
  } else {
    headers.set('x-forwarded-host', request.headers.get('host') ?? '');
  }

  // https on the domain listeners: Bun gives a TLS request an https URL
  headers.set('x-forwarded-proto', new URL(request.url).protocol.replace(':', ''));

  return headers;
}
