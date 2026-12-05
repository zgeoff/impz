// A lease holder's `sub` as the principal string impd stored before principals had IDs, which a
// target that predates them still matches. A tagged node's stable ID is an `n`, letters and digits,
// and `CNTRL`; any other `tailnet:` name is a user's login, which may hold no `@`.
const STABLE_NODE_ID = /^n[A-Za-z0-9]+CNTRL$/u;

export function toLegacyPrincipal(stored: string): string {
  if (stored === 'token:root') {
    return 'root';
  }

  if (stored.startsWith('ssh:')) {
    return `key:${stored.slice('ssh:'.length)}`;
  }

  if (stored.startsWith('tailnet:') && !STABLE_NODE_ID.test(stored.slice('tailnet:'.length))) {
    return `tailnet-user:${stored.slice('tailnet:'.length)}`;
  }

  return stored;
}
