import { resolveImpdUrl } from './resolve-impd-url';

interface LinkTarget {
  readonly origin: string;
  readonly url: `/${string}`;
}

// An oRPC link takes the origin apart from the path that every call starts with. It puts a query
// string in that path after the procedure's own path.
export function buildLinkTarget(base: string): LinkTarget {
  const resolved = resolveImpdUrl(base, '/rpc');
  const path = resolved.pathname.replace(/^\/+/u, '');

  return { origin: resolved.origin, url: `/${path}${resolved.search}` };
}
