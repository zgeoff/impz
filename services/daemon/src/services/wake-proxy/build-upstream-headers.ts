import type { StripSessionCookie } from './types';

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
  // null for impd's own API, which reads the session
  readonly stripSessionCookie: StripSessionCookie | null;
  readonly forwardsHost: boolean;
  readonly client: string | undefined;
  readonly protocol: string;
}

export function buildUpstreamHeaders(
  request: Request,
  options: Readonly<UpstreamHeaderOptions>,
): Headers {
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
  const strip = options.stripSessionCookie;
  const kept = cookie === null || strip === null ? cookie : strip(cookie);

  if (kept === null) {
    headers.delete('cookie');
  } else {
    headers.set('cookie', kept);
  }

  // one request per upstream connection: an idle keep-alive socket would
  // show as an established TCP connection in the guest and keep it awake
  headers.set('connection', 'close');

  const client = options.client;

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
  headers.set('x-forwarded-proto', options.protocol);

  return headers;
}
