import { resolveImpdUrl } from './resolve-impd-url';

interface LinkTarget {
  readonly origin: string;
  readonly url: `/${string}`;
}

// An oRPC link takes the origin apart from the path that every call starts with.
export function buildLinkTarget(base: string): LinkTarget {
  const resolved = resolveImpdUrl(base, '/rpc');

  return { origin: resolved.origin, url: `/${resolved.pathname.replace(/^\/+/u, '')}` };
}
