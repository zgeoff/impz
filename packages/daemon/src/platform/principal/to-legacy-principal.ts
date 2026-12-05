// A lease holder's `sub` as the principal string impd stored before principals had IDs, which a
// target that predates them still matches. A tailnet user's login holds an `@` and a tagged node's
// stable ID does not.
export function toLegacyPrincipal(stored: string): string {
  if (stored === 'token:root') {
    return 'root';
  }

  if (stored.startsWith('ssh:')) {
    return `key:${stored.slice('ssh:'.length)}`;
  }

  if (stored.startsWith('tailnet:') && stored.includes('@')) {
    return `tailnet-user:${stored.slice('tailnet:'.length)}`;
  }

  return stored;
}
