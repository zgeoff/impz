import type { AccessGrant, Scope } from '@impz/api';

interface LegacyHeld {
  readonly scope: Scope;
  readonly imps: readonly string[] | null;
}

// A token, tailnet rule, OAuth or MCP grant, SSH key, dashboard session or service client from
// before grants holds one grant: 'all' for no patterns, and a `names` selector otherwise. The
// scope and patterns are what the token stores until tokens hold grants.
export function toLegacyGrants(held: Readonly<LegacyHeld>): AccessGrant[] {
  return [{ scope: held.scope, on: held.imps === null ? 'all' : { names: held.imps } }];
}
